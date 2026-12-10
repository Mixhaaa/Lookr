// Display helpers: friendly names for metadata keys, icons per kind, value formatting.

import type { FunctionComponent } from 'preact';
import { formatBytes, sourceTypeTerm, type Field, type Kind } from '../core';
import { t } from '../i18n';
import {
  IconAperture,
  IconCamera,
  IconClock,
  IconEyeOff,
  IconImage,
  IconPin,
  IconQuestion,
  IconShield,
  IconSliders,
  IconSparkle,
  IconTag,
  IconText,
  IconUser,
  IconWindow,
} from './icons';

export const KIND_ICONS: Record<Kind, FunctionComponent<{ size?: number }>> = {
  location: IconPin,
  device: IconCamera,
  author: IconUser,
  dates: IconClock,
  software: IconWindow,
  description: IconText,
  camera: IconAperture,
  thumbnail: IconImage,
  'ai-params': IconSparkle,
  c2pa: IconShield,
  'ai-label': IconTag,
  hidden: IconEyeOff,
  other: IconQuestion,
  technical: IconSliders,
};

/** Order of kinds inside the "personal data" section. */
export const PRIVACY_KINDS: Kind[] = ['location', 'device', 'author', 'dates', 'description', 'software', 'camera', 'thumbnail', 'hidden', 'other'];
export const AI_KINDS: Kind[] = ['c2pa', 'ai-params', 'ai-label'];

/** Friendly names for the most common keys. The raw key is shown next to them. */
const KEY_LABELS: Record<string, string> = {
  GPSLatitude: 'Latitud',
  GPSLongitude: 'Longitud',
  'exif:GPSLatitude': 'Latitud',
  'exif:GPSLongitude': 'Longitud',
  GPSAltitude: 'Altitud',
  'exif:GPSAltitude': 'Altitud',
  GPSTimeStamp: 'Hora GPS',
  GPSDateStamp: 'Fecha GPS',
  'exif:GPSTimeStamp': 'Fecha y hora GPS',
  GPSImgDirection: 'Dirección de la cámara',
  GPSDestBearing: 'Dirección del objetivo',
  GPSTrack: 'Rumbo',
  GPSSpeed: 'Velocidad',
  GPSHPositioningError: 'Precisión',
  GPSDOP: 'Precisión',
  GPSProcessingMethod: 'Método de posicionamiento',
  GPSAreaInformation: 'Zona',
  GPSMapDatum: 'Sistema de referencia',
  GPSLatitudeRef: 'Hemisferio (N/S)',
  GPSLongitudeRef: 'Hemisferio (E/O)',
  GPSAltitudeRef: 'Altitud: referencia',
  GPSVersionID: 'Versión de GPS',
  'photoshop:City': 'Ciudad',
  'photoshop:State': 'Región',
  'photoshop:Country': 'País',
  'Iptc4xmpCore:Location': 'Lugar',
  'Iptc4xmpCore:CountryCode': 'Código de país',
  'Iptc4xmpExt:LocationCreated': 'Lugar de creación',
  'Iptc4xmpExt:LocationShown': 'Lugar que aparece',
  City: 'Ciudad',
  'Sub-location': 'Lugar',
  'Province-State': 'Región',
  'Country-PrimaryLocationName': 'País',
  'Country-PrimaryLocationCode': 'Código de país',
  ContentLocationName: 'Lugar',
  Make: 'Marca',
  Model: 'Modelo',
  'tiff:Make': 'Marca',
  'tiff:Model': 'Modelo',
  SerialNumber: 'Número de serie',
  BodySerialNumber: 'Número de serie',
  'exifEX:BodySerialNumber': 'Número de serie',
  'aux:SerialNumber': 'Número de serie',
  LensSerialNumber: 'Nº de serie del objetivo',
  'exifEX:LensSerialNumber': 'Nº de serie del objetivo',
  LensModel: 'Objetivo',
  'exifEX:LensModel': 'Objetivo',
  'aux:Lens': 'Objetivo',
  LensMake: 'Marca del objetivo',
  LensInfo: 'Datos del objetivo',
  HostComputer: 'Ordenador',
  CameraFirmware: 'Firmware',
  ImageUniqueID: 'Identificador único',
  MakerNote: 'Datos privados del fabricante',
  OwnerName: 'Propietario',
  CameraOwnerName: 'Propietario',
  'exifEX:CameraOwnerName': 'Propietario',
  'aux:OwnerName': 'Propietario',
  Artist: 'Autor',
  'tiff:Artist': 'Autor',
  Photographer: 'Fotógrafo',
  ImageEditor: 'Editor',
  XPAuthor: 'Autor (Windows)',
  'dc:creator': 'Autor',
  'dc:publisher': 'Editorial',
  'dc:contributor': 'Colaborador',
  'By-line': 'Autor',
  'By-lineTitle': 'Cargo del autor',
  'Writer-Editor': 'Redactor',
  'photoshop:CaptionWriter': 'Redactor',
  'photoshop:AuthorsPosition': 'Cargo del autor',
  Credit: 'Crédito',
  'photoshop:Credit': 'Crédito',
  Source: 'Fuente',
  'photoshop:Source': 'Fuente',
  Contact: 'Contacto',
  'dc:rights': 'Derechos',
  Copyright: 'Copyright',
  'tiff:Copyright': 'Copyright',
  CopyrightNotice: 'Copyright',
  'Iptc4xmpCore:CreatorContactInfo': 'Contacto del autor',
  'Iptc4xmpExt:ImageCreator': 'Autor',
  'Iptc4xmpExt:CopyrightOwner': 'Titular de los derechos',
  DateTime: 'Fecha de modificación',
  'tiff:DateTime': 'Fecha de modificación',
  DateTimeOriginal: 'Fecha de captura',
  'exif:DateTimeOriginal': 'Fecha de captura',
  DateTimeDigitized: 'Fecha de digitalización',
  'exif:DateTimeDigitized': 'Fecha de digitalización',
  CreateDate: 'Fecha de creación',
  'xmp:CreateDate': 'Fecha de creación',
  'xmp:ModifyDate': 'Fecha de modificación',
  'xmp:MetadataDate': 'Fecha de los metadatos',
  'photoshop:DateCreated': 'Fecha de creación',
  ModifyDate: 'Fecha de modificación',
  OffsetTime: 'Zona horaria',
  OffsetTimeOriginal: 'Zona horaria de la captura',
  OffsetTimeDigitized: 'Zona horaria de la digitalización',
  SubSecTime: 'Milisegundos',
  SubSecTimeOriginal: 'Milisegundos de la captura',
  SubSecTimeDigitized: 'Milisegundos de la digitalización',
  DateCreated: 'Fecha de creación',
  TimeCreated: 'Hora de creación',
  DigitalCreationDate: 'Fecha de digitalización',
  DigitalCreationTime: 'Hora de digitalización',
  Software: 'Programa',
  'tiff:Software': 'Programa',
  'xmp:CreatorTool': 'Programa',
  OriginatingProgram: 'Programa',
  ProgramVersion: 'Versión del programa',
  RAWDevelopingSoftware: 'Programa de revelado',
  'xmpMM:History': 'Historial de edición',
  'xmpMM:DerivedFrom': 'Creado a partir de',
  'xmpMM:Ingredients': 'Archivos de origen',
  'photoshop:History': 'Historial de Photoshop',
  'photoshop:DocumentAncestors': 'Documentos de origen',
  'Iptc4xmpExt:DigImageGUID': 'Identificador de la imagen',
  'xmpMM:DocumentID': 'ID del documento',
  'xmpMM:InstanceID': 'ID de la versión',
  'xmpMM:OriginalDocumentID': 'ID del documento original',
  'crs:RawFileName': 'Nombre del archivo RAW',
  ImageDescription: 'Descripción',
  'tiff:ImageDescription': 'Descripción',
  'dc:description': 'Descripción',
  'dc:title': 'Título',
  ImageTitle: 'Título',
  ObjectName: 'Título',
  Headline: 'Titular',
  'photoshop:Headline': 'Titular',
  'Caption-Abstract': 'Pie de foto',
  Caption: 'Pie de foto',
  Keywords: 'Palabra clave',
  'dc:subject': 'Palabras clave',
  SpecialInstructions: 'Instrucciones',
  'photoshop:Instructions': 'Instrucciones',
  'photoshop:TextLayers': 'Textos de las capas',
  'Iptc4xmpExt:PersonInImage': 'Personas en la imagen',
  'Iptc4xmpExt:Event': 'Evento',
  'Iptc4xmpCore:AltTextAccessibility': 'Texto alternativo',
  UserComment: 'Comentario',
  'exif:UserComment': 'Comentario',
  XPComment: 'Comentario (Windows)',
  XPTitle: 'Título (Windows)',
  XPSubject: 'Asunto (Windows)',
  XPKeywords: 'Palabras clave (Windows)',
  Comment: 'Comentario',
  Thumbnail: 'Miniatura',
  PhotoshopThumbnail: 'Miniatura de Photoshop',
  TrailingData: 'Datos después del final',
  parameters: 'Parámetros de generación',
  prompt: 'Prompt (formato API)',
  workflow: 'Workflow',
  'Content Credentials': 'Content Credentials',
  'Iptc4xmpExt:DigitalSourceType': 'Origen digital (IPTC)',
  'dcterms:provenance': 'Enlace a Content Credentials',
  ICC_Profile: 'Perfil de color',
  Orientation: 'Orientación',
  ExposureTime: 'Exposición',
  FNumber: 'Apertura',
  ISO: 'ISO',
  FocalLength: 'Distancia focal',
};

export function fieldLabel(f: Field): string {
  return KEY_LABELS[f.key] ?? f.key;
}

/** Fields people recognise first (latitude before GPSVersionID); otherwise the order in the file. */
function fieldRank(f: Field): number {
  if (/^(?:exif:)?GPS(?:Latitude|Longitude)$/.test(f.key)) return 0;
  if (/Ref$|^GPSVersionID$|^GPSMapDatum$/.test(f.key)) return 3;
  return KEY_LABELS[f.key] ? 1 : 2;
}

export function sortFields(fields: Field[]): Field[] {
  return fields
    .map((f, i) => ({ f, i, r: fieldRank(f) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.f);
}

export function sourceTypeLabel(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  const term = sourceTypeTerm(uri);
  return t.sourceTypes[term] ?? term;
}

/** The value as shown: binary data shows its size; the AI label shows its meaning. */
export function displayValue(f: Field): string {
  if (isSourceTypeField(f)) return sourceTypeLabel(f.value) ?? f.value;
  if (f.key === 'TrailingData') {
    const what = f.value === 'video' ? 'vídeo' : f.value === 'image' ? 'imagen' : 'datos';
    return f.size ? `${what} · ${formatBytes(f.size)}` : what;
  }
  if (f.value) return f.value;
  if (f.preview) return f.size ? `JPEG · ${formatBytes(f.size)}` : 'JPEG';
  if (f.size) return t.field.binary(formatBytes(f.size));
  return '—';
}

export function isSourceTypeField(f: Field): boolean {
  return f.key.endsWith('DigitalSourceType');
}

/** "EXIF · GPS", "PNG · zTXt"; a WebP EXIF chunk is just "EXIF", not "EXIF · EXIF". */
export function whereLabel(f: Field): string {
  return f.where && f.where !== f.group ? `${f.group} · ${f.where}` : f.group;
}

export function mapUrl(lat: number, lon: number): string {
  const la = lat.toFixed(5);
  const lo = lon.toFixed(5);
  return `https://www.openstreetmap.org/?mlat=${la}&mlon=${lo}#map=16/${la}/${lo}`;
}
