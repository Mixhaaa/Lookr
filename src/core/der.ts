// Minimal DER reader: gets the subject and issuer names out of an X.509 certificate.

interface Tlv {
  tag: number;
  start: number; // content start
  end: number; // content end
}

function readTlv(b: Uint8Array, o: number, limit = b.length): Tlv | undefined {
  if (o + 2 > limit) return undefined;
  const tag = b[o];
  let len = b[o + 1];
  let start = o + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || start + n > limit) return undefined;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[start + i];
    start += n;
  }
  const end = start + len;
  if (end > limit) return undefined;
  return { tag, start, end };
}

function children(b: Uint8Array, t: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let o = t.start;
  while (o < t.end) {
    const c = readTlv(b, o, t.end);
    if (!c) break;
    out.push(c);
    o = c.end;
  }
  return out;
}

const OIDS: Record<string, string> = {
  '550403': 'CN',
  '55040a': 'O',
  '55040b': 'OU',
  '550406': 'C',
};

function hex(b: Uint8Array, s: number, e: number): string {
  let h = '';
  for (let i = s; i < e; i++) h += b[i].toString(16).padStart(2, '0');
  return h;
}

function decodeString(b: Uint8Array, t: Tlv): string {
  const bytes = b.subarray(t.start, t.end);
  if (t.tag === 0x1e) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

export type DistinguishedName = Partial<Record<'CN' | 'O' | 'OU' | 'C', string>>;

function readName(b: Uint8Array, t: Tlv): DistinguishedName {
  const out: DistinguishedName = {};
  for (const rdn of children(b, t)) {
    for (const atv of children(b, rdn)) {
      const [oid, value] = children(b, atv);
      if (!oid || !value || oid.tag !== 0x06) continue;
      const key = OIDS[hex(b, oid.start, oid.end)];
      if (key && !out[key as keyof DistinguishedName]) out[key as keyof DistinguishedName] = decodeString(b, value);
    }
  }
  return out;
}

export function certificateNames(der: Uint8Array): { subject: DistinguishedName; issuer: DistinguishedName } | undefined {
  try {
    const cert = readTlv(der, 0);
    if (!cert || cert.tag !== 0x30) return undefined;
    const [tbs] = children(der, cert);
    if (!tbs || tbs.tag !== 0x30) return undefined;
    const parts = children(der, tbs);
    let i = 0;
    if (parts[0]?.tag === 0xa0) i++; // version
    // serialNumber, signature algorithm, issuer, validity, subject
    const issuer = parts[i + 2];
    const subject = parts[i + 4];
    if (!issuer || !subject) return undefined;
    return { subject: readName(der, subject), issuer: readName(der, issuer) };
  } catch {
    return undefined;
  }
}
