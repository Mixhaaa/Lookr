#!/usr/bin/env python3
"""Generates the test files in tests/fixtures/generated/.

Requires Pillow (with AVIF support). The C2PA samples also need the `cryptography` package,
and the HEIC and video samples need ffmpeg (with libx264 and libx265).
The EXIF, IPTC, JUMBF and CBOR writers here are written independently from the
TypeScript code, so the tests check the engine against a second implementation.

All names, keys and coordinates are fake.
"""

import hashlib
import io
import json
import math
import os
import re
import struct
import subprocess
import tempfile
import uuid as uuidlib

from PIL import Image, ImageCms, ImageDraw, ImageFilter, PngImagePlugin

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'tests', 'fixtures', 'generated')

# Fake credentials in the real formats, so the detector has something to find.
# Each is written in pieces so that no line of this file looks like a real key to secret scanners.
FAKE_GOOGLE_KEY = 'AIza' + 'Sy' + 'FAKEkeyForLookrTests' + '0' * 13  # 39 characters
FAKE_ANTHROPIC_KEY = 'sk-' + 'ant-api03-' + 'FAKE' + 'x9' * 20 + 'TESTONLY'
FAKE_HF_TOKEN = 'hf' + '_' + 'FakeTokenForLookrTests1234567890'
FAKE_WEBHOOK = 'https://discord.com/api/' + 'webhooks/123456789012345678/FAKEwebhookTokenForLookrTests_abcdef'
assert len(FAKE_GOOGLE_KEY) == 39


def base_image(w=320, h=240, mode='RGB', seed=0):
    img = Image.new(mode, (w, h))
    px = img.load()
    for y in range(h):
        for x in range(w):
            r = (x * 255 // w + seed * 40) % 256
            g = (y * 255 // h) % 256
            b = ((x + y) * 3 + seed * 17) % 256
            px[x, y] = (r, g, b, 255) if mode == 'RGBA' else (r, g, b)
    d = ImageDraw.Draw(img)
    d.ellipse((w // 4, h // 4, w * 3 // 4, h * 3 // 4), outline=(255, 255, 255), width=4)
    d.rectangle((10, 10, 60, 40), fill=(20, 20, 20))
    return img


def srgb_icc():
    icc = bytearray(ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes())
    # LittleCMS stamps the creation date into the header; a fixed one keeps the fixtures reproducible.
    icc[24:36] = struct.pack('>6H', 2026, 1, 1, 0, 0, 0)
    return bytes(icc)


# ---------------------------------------------------------------- TIFF / EXIF

BYTE, ASCII, SHORT, LONG, RATIONAL, UNDEFINED = 1, 2, 3, 4, 5, 7
SIZES = {BYTE: 1, ASCII: 1, SHORT: 2, LONG: 4, RATIONAL: 8, UNDEFINED: 1}


def _value_bytes(typ, value, e):
    if typ == ASCII:
        data = value.encode('utf-8') + b'\0'
        return data, len(data)
    if typ in (UNDEFINED, BYTE) and isinstance(value, (bytes, bytearray)):
        return bytes(value), len(value)
    if typ == BYTE:
        return bytes(value), len(value)
    if typ == SHORT:
        return b''.join(struct.pack(e + 'H', v) for v in value), len(value)
    if typ == LONG:
        return b''.join(struct.pack(e + 'I', v) for v in value), len(value)
    if typ == RATIONAL:
        return b''.join(struct.pack(e + 'II', n, d) for n, d in value), len(value)
    raise ValueError(typ)


def build_tiff(ifd0, exif=None, gps=None, interop=None, ifd1=None, thumb=None, little=True):
    """Each IFD is a list of (tag, type, value). Returns the TIFF bytes (no 'Exif' header)."""
    e = '<' if little else '>'
    ifds = {'ifd0': list(ifd0), 'exif': list(exif or []), 'gps': list(gps or []), 'interop': list(interop or []), 'ifd1': list(ifd1 or [])}
    if ifds['interop']:
        ifds['exif'].append((0xA005, LONG, ['@interop']))
    if ifds['exif']:
        ifds['ifd0'].append((0x8769, LONG, ['@exif']))
    if ifds['gps']:
        ifds['ifd0'].append((0x8825, LONG, ['@gps']))
    if thumb is not None:
        ifds['ifd1'].append((0x0201, LONG, ['@thumb']))
        ifds['ifd1'].append((0x0202, LONG, [len(thumb)]))
    order = [k for k in ('ifd0', 'exif', 'interop', 'gps', 'ifd1') if ifds[k]]

    def size_of(entries):
        n = 2 + 12 * len(entries) + 4
        for tag, typ, value in entries:
            if isinstance(value, list) and value and isinstance(value[0], str) and value[0].startswith('@'):
                continue
            data, _ = _value_bytes(typ, value, e)
            if len(data) > 4:
                n += len(data) + (len(data) & 1)
        return n

    offsets = {}
    pos = 8
    for k in order:
        ifds[k].sort(key=lambda x: x[0])
        offsets[k] = pos
        pos += size_of(ifds[k])
    if thumb is not None:
        offsets['thumb'] = pos
        pos += len(thumb)
    buf = bytearray(pos)
    buf[0:8] = (b'II' if little else b'MM') + struct.pack(e + 'HI', 42, 8)
    for k in order:
        entries = ifds[k]
        off = offsets[k]
        struct.pack_into(e + 'H', buf, off, len(entries))
        data_off = off + 2 + 12 * len(entries) + 4
        for i, (tag, typ, value) in enumerate(entries):
            eo = off + 2 + 12 * i
            if isinstance(value, list) and value and isinstance(value[0], str) and value[0].startswith('@'):
                struct.pack_into(e + 'HHII', buf, eo, tag, LONG, 1, offsets[value[0][1:]])
                continue
            data, count = _value_bytes(typ, value, e)
            struct.pack_into(e + 'HHI', buf, eo, tag, typ, count)
            if len(data) <= 4:
                buf[eo + 8:eo + 8 + len(data)] = data
            else:
                struct.pack_into(e + 'I', buf, eo + 8, data_off)
                buf[data_off:data_off + len(data)] = data
                data_off += len(data) + (len(data) & 1)
        nxt = offsets['ifd1'] if (k == 'ifd0' and 'ifd1' in offsets) else 0
        struct.pack_into(e + 'I', buf, off + 2 + 12 * len(entries), nxt)
    if thumb is not None:
        buf[offsets['thumb']:offsets['thumb'] + len(thumb)] = thumb
    return bytes(buf)


def ucs2(s):
    return s.encode('utf-16-le') + b'\0\0'


def camera_exif(thumb, little=True, with_thumb=True, size=(320, 240)):
    ifd0 = [
        (0x010F, ASCII, 'Canon'),
        (0x0110, ASCII, 'Canon EOS R6'),
        (0x0112, SHORT, [6]),
        (0x011A, RATIONAL, [(72, 1)]),
        (0x011B, RATIONAL, [(72, 1)]),
        (0x0128, SHORT, [2]),
        (0x0131, ASCII, 'Adobe Photoshop 26.0 (Windows)'),
        (0x0132, ASCII, '2026:05:01 10:20:30'),
        (0x013B, ASCII, 'María López'),
        (0x8298, ASCII, '© María López'),
        (0x010E, ASCII, 'Cumpleaños de Lucía'),
        (0x0213, SHORT, [2]),
        (0x9C9D, BYTE, ucs2('María López')),
    ]
    maker = b'Canon\0' + b'SERIAL=032021001234;OWNER=Maria;' + bytes(range(64))
    exif = [
        (0x829A, RATIONAL, [(1, 250)]),
        (0x829D, RATIONAL, [(28, 10)]),
        (0x8827, SHORT, [400]),
        (0x9000, UNDEFINED, b'0232'),
        (0x9003, ASCII, '2026:05:01 10:20:30'),
        (0x9004, ASCII, '2026:05:01 10:20:30'),
        (0x9011, ASCII, '+02:00'),
        (0x9101, UNDEFINED, b'\x01\x02\x03\x00'),
        (0x920A, RATIONAL, [(50, 1)]),
        (0x927C, UNDEFINED, maker),
        (0x9286, UNDEFINED, b'ASCII\0\0\0' + 'Contraseña del wifi: casa1234'.encode('latin-1')),
        (0xA000, UNDEFINED, b'0100'),
        (0xA001, SHORT, [1]),
        (0xA002, LONG, [size[0]]),
        (0xA003, LONG, [size[1]]),
        (0xA420, ASCII, '4a3b2c1d0e0f11223344556677889900'),
        (0xA430, ASCII, 'María López'),
        (0xA431, ASCII, '032021001234'),
        (0xA434, ASCII, 'RF50mm F1.8 STM'),
        (0xA435, ASCII, 'LS-77812'),
    ]
    gps = [
        (0x0000, BYTE, [2, 3, 0, 0]),
        (0x0001, ASCII, 'N'),
        (0x0002, RATIONAL, [(40, 1), (25, 1), (78, 10)]),
        (0x0003, ASCII, 'W'),
        (0x0004, RATIONAL, [(3, 1), (42, 1), (126, 10)]),
        (0x0005, BYTE, [0]),
        (0x0006, RATIONAL, [(657, 1)]),
        (0x0007, RATIONAL, [(8, 1), (20, 1), (30, 1)]),
        (0x001D, ASCII, '2026:05:01'),
    ]
    interop = [(0x0001, ASCII, 'R98'), (0x0002, UNDEFINED, b'0100')]
    ifd1 = [(0x0103, SHORT, [6]), (0x011A, RATIONAL, [(72, 1)]), (0x011B, RATIONAL, [(72, 1)]), (0x0128, SHORT, [2])]
    if not with_thumb:
        return build_tiff(ifd0, exif, gps, interop, little=little)
    return build_tiff(ifd0, exif, gps, interop, ifd1, thumb, little=little)


# ---------------------------------------------------------------- XMP / IPTC

def xmp_packet(body, toolkit='Adobe XMP Core 9.1-c002 79.a6a6396, 2024/03/12-07:48:23'):
    return (
        '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n'
        f'<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="{toolkit}">\n'
        ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n'
        f'{body}\n'
        ' </rdf:RDF>\n</x:xmpmeta>\n' + ' ' * 200 + '\n<?xpacket end="w"?>'
    ).encode('utf-8')


CAMERA_XMP = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
    xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
    xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmp:CreatorTool="Adobe Photoshop 26.0 (Windows)"
    xmp:CreateDate="2026-05-01T10:20:30+02:00"
    photoshop:City="Madrid"
    photoshop:Country="España"
    xmpMM:DocumentID="xmp.did:5f1c2d3e-aaaa-bbbb-cccc-1234567890ab"
    crs:RawFileName="IMG_2041.CR3">
   <dc:creator><rdf:Seq><rdf:li>María López</rdf:li></rdf:Seq></dc:creator>
   <dc:rights><rdf:Alt><rdf:li xml:lang="x-default">© María López</rdf:li></rdf:Alt></dc:rights>
   <xmpMM:History>
    <rdf:Seq>
     <rdf:li stEvt:action="saved" stEvt:softwareAgent="Adobe Photoshop 26.0 (Windows)" stEvt:when="2026-05-01T11:00:00+02:00" stEvt:changed="/"/>
    </rdf:Seq>
   </xmpMM:History>
   <Iptc4xmpCore:CreatorContactInfo rdf:parseType="Resource">
    <Iptc4xmpCore:CiEmailWork>maria.lopez@fotos-maria.invalid</Iptc4xmpCore:CiEmailWork>
    <Iptc4xmpCore:CiAdrCity>Madrid</Iptc4xmpCore:CiAdrCity>
   </Iptc4xmpCore:CreatorContactInfo>
  </rdf:Description>''')


def iim(record, dataset, value):
    data = value if isinstance(value, bytes) else value.encode('utf-8')
    return bytes([0x1C, record, dataset]) + struct.pack('>H', len(data)) + data


def resource(rid, data):
    out = b'8BIM' + struct.pack('>H', rid) + b'\0\0' + struct.pack('>I', len(data)) + data
    return out + (b'\0' if len(data) % 2 else b'')


def photoshop_app13():
    import hashlib
    block = b''.join([
        iim(1, 90, b'\x1b%G'),
        iim(2, 0, b'\x00\x04'),
        iim(2, 80, 'María López'),
        iim(2, 90, 'Madrid'),
        iim(2, 101, 'España'),
        iim(2, 120, 'Cumpleaños de Lucía en casa'),
        iim(2, 25, 'familia'),
        iim(2, 25, 'cumpleaños'),
    ])
    return b'Photoshop 3.0\0' + resource(0x0404, block) + resource(0x0425, hashlib.md5(block).digest())


# ---------------------------------------------------------------- JPEG helpers

def jpeg_segment(marker, payload):
    return bytes([0xFF, marker]) + struct.pack('>H', len(payload) + 2) + payload


def insert_after_soi(jpeg, segments):
    """Inserts segments after SOI and an optional JFIF APP0."""
    pos = 2
    if jpeg[2:4] == b'\xff\xe0':
        pos = 4 + struct.unpack('>H', jpeg[4:6])[0]
    return jpeg[:pos] + b''.join(segments) + jpeg[pos:]


def jpeg_bytes(img, **kw):
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=88, **kw)
    return buf.getvalue()


# ---------------------------------------------------------------- PNG helpers

def png_chunk(typ, data):
    import zlib
    body = typ + data
    return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)


def png_insert_after_ihdr(png, chunks):
    pos = 8 + 8 + 13 + 4
    return png[:pos] + b''.join(chunks) + png[pos:]


def itxt(keyword, text):
    return png_chunk(b'iTXt', keyword.encode('latin-1') + b'\0\0\0\0\0' + text.encode('utf-8'))


# ---------------------------------------------------------------- CBOR / JUMBF / C2PA

def cbor(v):
    def head(major, n):
        if n < 24:
            return bytes([(major << 5) | n])
        if n < 256:
            return bytes([(major << 5) | 24, n])
        if n < 65536:
            return bytes([(major << 5) | 25]) + struct.pack('>H', n)
        return bytes([(major << 5) | 26]) + struct.pack('>I', n)

    if isinstance(v, bool):
        return b'\xf5' if v else b'\xf4'
    if v is None:
        return b'\xf6'
    if isinstance(v, int):
        return head(0, v) if v >= 0 else head(1, -1 - v)
    if isinstance(v, bytes):
        return head(2, len(v)) + v
    if isinstance(v, str):
        b = v.encode('utf-8')
        return head(3, len(b)) + b
    if isinstance(v, list):
        return head(4, len(v)) + b''.join(cbor(x) for x in v)
    if isinstance(v, dict):
        return head(5, len(v)) + b''.join(cbor(k) + cbor(x) for k, x in v.items())
    if isinstance(v, tuple) and v[0] == 'tag':
        return head(6, v[1]) + cbor(v[2])
    raise TypeError(type(v))


def jbox(typ, payload):
    return struct.pack('>I', 8 + len(payload)) + typ + payload


def c2pa_uuid(four):
    # The C2PA/JUMBF UUIDs are a four-character code followed by a fixed suffix.
    return four + bytes.fromhex('00110010800000AA00389B71')


UUID_STORE = c2pa_uuid(b'c2pa')
UUID_MANIFEST = c2pa_uuid(b'c2ma')
UUID_ASSERTIONS = c2pa_uuid(b'c2as')
UUID_CLAIM = c2pa_uuid(b'c2cl')
UUID_SIGNATURE = c2pa_uuid(b'c2cs')
UUID_CBOR = c2pa_uuid(b'cbor')
UUID_JSON = c2pa_uuid(b'json')
UUID_EMBEDDED = bytes.fromhex('40CB0C32BB8A489DA70B2AD6F47F4369')


def superbox(uuid16, label, children):
    jumd = jbox(b'jumd', uuid16 + b'\x03' + label.encode('utf-8') + b'\0')
    return jbox(b'jumb', jumd + b''.join(children))


def cbor_assertion(label, obj):
    return superbox(UUID_CBOR, label, [jbox(b'cbor', cbor(obj))])


def json_assertion(label, obj):
    return superbox(UUID_JSON, label, [jbox(b'json', json.dumps(obj).encode('utf-8'))])


def thumb_assertion(label, jpeg):
    return superbox(UUID_EMBEDDED, label, [jbox(b'bfdb', b'\x00image/jpeg\0'), jbox(b'bidb', jpeg)])


def make_signer(org):
    import datetime
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    # A key derived from the organisation name, and deterministic signatures (RFC 6979) below,
    # so that running this script again produces the same bytes.
    order = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
    secret = int.from_bytes(hashlib.sha256(b'lookr-test-key:' + org.encode()).digest(), 'big') % (order - 1) + 1
    key = ec.derive_private_key(secret, ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f'{org} Signer'), x509.NameAttribute(NameOID.ORGANIZATION_NAME, org)])
    issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Lookr Test CA'), x509.NameAttribute(NameOID.ORGANIZATION_NAME, 'Lookr Test CA')])
    now = datetime.datetime(2026, 1, 1)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(1234)
        .not_valid_before(now)
        .not_valid_after(now + datetime.timedelta(days=3650))
        .sign(key, hashes.SHA256(), ecdsa_deterministic=True)
    )
    return key, cert.public_bytes(serialization.Encoding.DER)


def cose_sign(key, cert_der, payload):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    protected = cbor({1: -7, 33: [cert_der]})
    to_sign = cbor(['Signature1', protected, b'', payload])
    der = key.sign(to_sign, ec.ECDSA(hashes.SHA256(), deterministic_signing=True))
    r, s = decode_dss_signature(der)
    sig = r.to_bytes(32, 'big') + s.to_bytes(32, 'big')
    return cbor(('tag', 18, [protected, {}, None, sig]))


def manifest(org, generator, assertions, title='image'):
    key, cert = make_signer(org)
    label = f'urn:c2pa:{uuidlib.uuid5(uuidlib.NAMESPACE_URL, org)}'
    store = superbox(UUID_ASSERTIONS, 'c2pa.assertions', assertions)
    claim_obj = {
        'instanceID': 'xmp:iid:' + str(uuidlib.UUID(int=12345)),
        'claim_generator_info': {'name': generator, 'version': '1.0'},
        'signature': 'self#jumbf=c2pa.signature',
        'created_assertions': [{'url': 'self#jumbf=c2pa.assertions/c2pa.actions.v2', 'hash': b'\x00' * 32}],
        'dc:title': title,
    }
    claim_bytes = cbor(claim_obj)
    claim = superbox(UUID_CLAIM, 'c2pa.claim.v2', [jbox(b'cbor', claim_bytes)])
    signature = superbox(UUID_SIGNATURE, 'c2pa.signature', [jbox(b'cbor', cose_sign(key, cert, claim_bytes))])
    return superbox(UUID_MANIFEST, label, [store, claim, signature])


def store(manifests):
    return superbox(UUID_STORE, 'c2pa', manifests)


def jpeg_app11(jumbf, max_payload=4000):
    """Splits a JUMBF box into APP11 segments (repeating the box header in each one)."""
    header, body = jumbf[:8], jumbf[8:]
    chunks = [body[i:i + max_payload] for i in range(0, len(body), max_payload)]
    segs = []
    for i, chunk in enumerate(chunks):
        payload = b'JP' + struct.pack('>HI', 1, i + 1) + header + chunk
        segs.append(jpeg_segment(0xEB, payload))
    return segs


IPTC = 'http://cv.iptc.org/newscodes/digitalsourcetype/'


# ---------------------------------------------------------------- fixtures

def write(name, data):
    with open(os.path.join(OUT, name), 'wb') as f:
        f.write(data)
    print(f'{name:28s} {len(data):8d} bytes')


def camera_jpeg(img, original):
    """A photo with GPS, serial numbers, author, a thumbnail of `original` and a hidden video."""
    thumb = jpeg_bytes(original.resize((160, 120) if original.width >= original.height else (120, 160)))
    exif = camera_exif(thumb, little=False, size=img.size)
    jpeg = jpeg_bytes(img, icc_profile=srgb_icc(), comment=b'Editado en el PC de MARIA-PC')
    jpeg = insert_after_soi(jpeg, [
        jpeg_segment(0xE1, b'Exif\0\0' + exif),
        jpeg_segment(0xE1, b'http://ns.adobe.com/xap/1.0/\0' + CAMERA_XMP),
        jpeg_segment(0xED, photoshop_app13()),
        jpeg_segment(0xEC, b'Ducky\x00\x01\x00\x04\x00\x00\x00\x50\x00\x00'),
    ])
    # A "motion photo" video appended after the end of the image.
    video = struct.pack('>I', 24) + b'ftypmp42' + b'\0\0\0\0' + b'mp42isom' + bytes(range(256)) * 8
    return jpeg + video


def make_camera_jpeg():
    img = base_image(320, 240)
    # The thumbnail shows the photo before it was cropped (a different picture).
    original = base_image(400, 300, seed=3)
    ImageDraw.Draw(original).text((20, 250), 'ANTES DEL RECORTE', fill=(255, 0, 0))
    write('camera.jpg', camera_jpeg(img, original))


def make_a1111_png():
    img = base_image(256, 192, seed=1)
    info = PngImagePlugin.PngInfo()
    info.add_text('parameters', (
        'a portrait of an astronaut cat, studio light, 85mm\n'
        'Negative prompt: blurry, lowres\n'
        'Steps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 1234567890, Size: 1024x768, '
        'Model hash: 31e35c80fc, Model: sd_xl_base_1.0, Version: v1.10.1'
    ))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=info, icc_profile=srgb_icc(), dpi=(300, 300))
    png = buf.getvalue()
    tim = png_chunk(b'tIME', struct.pack('>HBBBBB', 2026, 5, 2, 9, 30, 0))
    write('ai-a1111.png', png_insert_after_ihdr(png, [tim]))


def make_comfy_png():
    img = base_image(256, 256, seed=2)
    prompt = {
        '3': {'class_type': 'KSampler', 'inputs': {'seed': 42, 'steps': 20, 'cfg': 7.5, 'sampler_name': 'euler'}},
        '6': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'retrato de mi vecina en la playa'}},
        '9': {'class_type': 'GeminiNode', 'inputs': {'api_key': FAKE_GOOGLE_KEY, 'prompt': 'describe the image'}},
    }
    workflow = {
        'last_node_id': 9,
        'nodes': [
            {'id': 4, 'type': 'CheckpointLoaderSimple', 'widgets_values': ['C:\\Users\\maria\\ComfyUI\\models\\checkpoints\\juggernaut_xl.safetensors']},
            {'id': 9, 'type': 'GeminiNode', 'widgets_values': [FAKE_GOOGLE_KEY, 'describe the image']},
            {'id': 10, 'type': 'ClaudeNode', 'mode': 4, 'widgets_values': [FAKE_ANTHROPIC_KEY]},
            {'id': 11, 'type': 'DiscordNotify', 'widgets_values': [FAKE_WEBHOOK]},
            {'id': 12, 'type': 'HFModelDownloader', 'widgets_values': ['stabilityai/sdxl-turbo', FAKE_HF_TOKEN]},
        ],
        'links': [[1, 4, 0, 3, 0, 'MODEL']],
        'version': 0.4,
    }
    info = PngImagePlugin.PngInfo()
    info.add_text('prompt', json.dumps(prompt))
    info.add_text('workflow', json.dumps(workflow), zip=True)
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=info)
    write('ai-comfyui.png', buf.getvalue())


def make_novelai_png():
    img = base_image(200, 200, mode='RGBA', seed=4)
    comment = {
        'prompt': '1girl, red scarf, snowy street',
        'steps': 28,
        'height': 1216,
        'width': 832,
        'scale': 5.0,
        'uncond_scale': 0.0,
        'seed': 3141592653,
        'sampler': 'k_euler_ancestral',
        'uc': 'lowres, bad anatomy',
        'request_type': 'PromptGenerateRequest',
    }
    info = PngImagePlugin.PngInfo()
    info.add_text('Title', 'NovelAI generated image')
    info.add_text('Description', '1girl, red scarf, snowy street')
    info.add_text('Software', 'NovelAI')
    info.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
    info.add_text('Generation time', '3.2')
    info.add_text('Comment', json.dumps(comment))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=info)
    write('ai-novelai.png', buf.getvalue())


def make_midjourney_png():
    img = base_image(240, 135, seed=5)
    xmp = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
    Iptc4xmpExt:DigImageGUID="5f0e7a2b-0c1d-4e5f-8a9b-0123456789ab"
    xmp:CreateDate="2026-04-11T18:02:11Z">
   <dc:creator><rdf:Seq><rdf:li>pablo_mj</rdf:li></rdf:Seq></dc:creator>
   <dc:description><rdf:Alt><rdf:li xml:lang="x-default">a lighthouse at dusk, cinematic --ar 16:9 --v 7 Job ID: 5f0e7a2b-0c1d-4e5f-8a9b-0123456789ab</rdf:li></rdf:Alt></dc:description>
  </rdf:Description>''', toolkit='XMP Core 6.0.0')
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    png = png_insert_after_ihdr(buf.getvalue(), [itxt('XML:com.adobe.xmp', xmp.decode('utf-8'))])
    write('midjourney.png', png)


def make_photo_webp():
    img = base_image(300, 200, seed=6)
    exif = b'Exif\0\0' + camera_exif(None, little=True, with_thumb=False)
    buf = io.BytesIO()
    img.save(buf, 'WEBP', quality=80, exif=exif, icc_profile=srgb_icc(), xmp=CAMERA_XMP)
    write('photo.webp', buf.getvalue())


def make_simple_webp():
    buf = io.BytesIO()
    base_image(64, 64, seed=7).save(buf, 'WEBP', lossless=True)
    write('simple.webp', buf.getvalue())


def make_c2pa_ai_png():
    thumb = jpeg_bytes(base_image(160, 120, seed=8))
    m = manifest('Lookr Test AI Inc.', 'Lookr Test Generator', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.created', 'digitalSourceType': IPTC + 'trainedAlgorithmicMedia', 'softwareAgent': {'name': 'Lookr Test Model'}},
        ]}),
        thumb_assertion('c2pa.thumbnail.claim.jpeg', thumb),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ])
    buf = io.BytesIO()
    base_image(320, 240, seed=8).save(buf, 'PNG')
    write('c2pa-ai.png', png_insert_after_ihdr(buf.getvalue(), [png_chunk(b'caBX', store([m]))]))


def make_c2pa_camera_jpeg():
    m = manifest('Lookr Test Camera Co.', 'Lookr Camera Firmware', [
        cbor_assertion('c2pa.actions.v2', {'actions': [{'action': 'c2pa.created', 'digitalSourceType': IPTC + 'digitalCapture'}]}),
        json_assertion('stds.exif', {'@context': {'exif': 'http://ns.adobe.com/exif/1.0/'}, 'exif:GPSLatitude': '40,25.13N', 'exif:GPSLongitude': '3,42.21W', 'exif:Make': 'Lookr'}),
        cbor_assertion('cawg.identity', {'signer_payload': {'sig_type': 'cawg.x509.cose'}, 'signature': b'\x00' * 16}),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ])
    exif = camera_exif(None, little=True, with_thumb=False)
    jpeg = jpeg_bytes(base_image(320, 240, seed=9))
    jpeg = insert_after_soi(jpeg, [jpeg_segment(0xE1, b'Exif\0\0' + exif)] + jpeg_app11(store([m]), max_payload=700))
    write('c2pa-camera.jpg', jpeg)


def make_c2pa_edit_webp():
    ingredient_thumb = jpeg_bytes(base_image(120, 80, seed=10))
    m = manifest('Lookr Test Editor Inc.', 'Lookr Photo Editor', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.opened', 'softwareAgent': 'Lookr Photo Editor 3.1'},
            {'action': 'c2pa.edited', 'digitalSourceType': IPTC + 'compositeWithTrainedAlgorithmicMedia', 'softwareAgent': 'Lookr Generative Fill'},
        ]}),
        cbor_assertion('c2pa.ingredient.v3', {'dc:title': 'IMG_2041.jpg', 'dc:format': 'image/jpeg', 'relationship': 'parentOf'}),
        thumb_assertion('c2pa.thumbnail.ingredient.jpeg', ingredient_thumb),
        cbor_assertion('c2pa.soft-binding', {'alg': 'com.example.watermark', 'blocks': []}),
    ])
    img = base_image(300, 200, seed=10)
    buf = io.BytesIO()
    img.save(buf, 'WEBP', quality=80, exif=b'Exif\0\0' + camera_exif(None, with_thumb=False), xmp=CAMERA_XMP)
    data = bytearray(buf.getvalue())
    chunk = b'C2PA' + struct.pack('<I', len(store([m]))) + store([m])
    if len(chunk) % 2:
        chunk += b'\0'
    data += chunk
    struct.pack_into('<I', data, 4, len(data) - 8)
    write('c2pa-edit.webp', bytes(data))


# ---------------------------------------------------------------- GIF helpers

def gif_screen_end(gif):
    """Offset just after the logical screen descriptor and the global color table."""
    packed = gif[10]
    return 13 + (3 * 2 ** ((packed & 7) + 1) if packed & 0x80 else 0)


def gif_sub_blocks(data):
    out = b''.join(bytes([len(data[i:i + 255])]) + data[i:i + 255] for i in range(0, len(data), 255))
    return out + b'\0'


def gif_app(ident, payload):
    assert len(ident) == 11
    return b'\x21\xff\x0b' + ident + gif_sub_blocks(payload)


def gif_xmp(packet):
    # XMP spec part 3: raw packet followed by a 258-byte "magic trailer".
    trailer = b'\x01' + bytes(range(255, -1, -1)) + b'\x00'
    return b'\x21\xff\x0bXMP DataXMP' + packet + trailer


def gif_comment(text):
    return b'\x21\xfe' + gif_sub_blocks(text.encode('utf-8'))


GIF_XMP = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmp:CreatorTool="Lookr Test GIF Maker 2.0"
    xmp:CreateDate="2026-05-01T10:20:30+02:00"
    exif:GPSLatitude="40,25.1298N"
    exif:GPSLongitude="3,42.2100W">
   <dc:creator><rdf:Seq><rdf:li>María López</rdf:li></rdf:Seq></dc:creator>
  </rdf:Description>''')


def make_animated_gif():
    frames = []
    for i in range(3):
        img = Image.new('RGB', (120, 90), (240, 240, 240))
        d = ImageDraw.Draw(img)
        d.ellipse((10 + i * 30, 20, 50 + i * 30, 60), fill=(220, 40 + i * 60, 60))
        d.rectangle((0, 75, 119, 89), fill=(30, 90, 200))
        frames.append(img.convert('P', palette=Image.ADAPTIVE, colors=16))
    buf = io.BytesIO()
    frames[0].save(buf, 'GIF', save_all=True, append_images=frames[1:], duration=[120, 80, 200], loop=0,
                   comment=b'Created with Lookr Test GIF Maker 2.0', optimize=False)
    gif = buf.getvalue()
    pos = gif_screen_end(gif)
    ps = photoshop_app13()[len(b'Photoshop 3.0\0'):]
    # A tiny ZIP after the end of the GIF ("GIFAR"-style polyglot).
    zbuf = io.BytesIO()
    import zipfile
    with zipfile.ZipFile(zbuf, 'w') as z:
        z.writestr(zipfile.ZipInfo('notas.txt', (2026, 5, 1, 10, 20, 30)), 'clave del portátil: 1234')
    extra = [
        gif_xmp(GIF_XMP),
        gif_app(b'MGK8BIM0000', ps),
        gif_app(b'LOOKRTST1.0', ('token=' + FAKE_HF_TOKEN).encode()),
        gif_comment('Para el cumpleaños de Lucía, en casa de María'),
    ]
    assert gif.endswith(b'\x3b')
    write('animated.gif', gif[:pos] + b''.join(extra) + gif[pos:] + zbuf.getvalue())


def make_ai_gif87a():
    img = base_image(64, 48, seed=3).convert('P', palette=Image.ADAPTIVE, colors=32)
    buf = io.BytesIO()
    img.save(buf, 'GIF')
    gif = buf.getvalue()
    assert gif[:6] == b'GIF87a', gif[:6]
    params = ('a cat astronaut floating in space, 8k\n'
              'Negative prompt: blurry, lowres\n'
              'Steps: 20, Sampler: Euler a, CFG scale: 7, Seed: 1234, Size: 64x48, Model: sdxl_base_1.0')
    pos = gif_screen_end(gif)
    # Comments are a GIF89a feature; some programs add them without changing the version.
    write('ai-87a.gif', gif[:pos] + gif_comment(params) + gif[pos:])


# ---------------------------------------------------------------- SVG

def data_uri(mime, data):
    import base64
    return f'data:{mime};base64,' + base64.b64encode(data).decode('ascii')


def make_inkscape_svg():
    photo = jpeg_bytes(base_image(48, 32, seed=5), exif=b'Exif\0\0' + camera_exif(None, with_thumb=False))
    svg = f'''<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->

<svg
   width="200"
   height="120"
   viewBox="0 0 200 120"
   version="1.1"
   id="svg1"
   inkscape:version="1.3.2 (091e20e, 2023-11-25)"
   sodipodi:docname="logo-cliente-secreto.svg"
   inkscape:export-filename="/home/maria/Documentos/clientes/logo.png"
   inkscape:export-xdpi="96"
   inkscape:export-ydpi="96"
   xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"
   xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"
   xmlns:xlink="http://www.w3.org/1999/xlink"
   xmlns="http://www.w3.org/2000/svg"
   xmlns:svg="http://www.w3.org/2000/svg"
   xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
   xmlns:cc="http://creativecommons.org/ns#"
   xmlns:dc="http://purl.org/dc/elements/1.1/">
  <title
     id="title1">Logo de la empresa</title>
  <desc
     id="desc1">Boceto para el cliente de María</desc>
  <sodipodi:namedview
     id="namedview1"
     pagecolor="#ffffff"
     bordercolor="#000000"
     inkscape:zoom="2.5"
     inkscape:cx="100"
     inkscape:cy="60"
     inkscape:window-width="1920"
     inkscape:window-height="1011"
     inkscape:current-layer="layer1" />
  <defs
     id="defs1">
    <inkscape:perspective
       sodipodi:type="inkscape:persp3d"
       inkscape:vp_x="0 : 60 : 1"
       inkscape:vp_y="0 : 1000 : 0"
       inkscape:vp_z="200 : 60 : 1"
       inkscape:persp3d-origin="100 : 40 : 1"
       id="perspective1" />
    <linearGradient
       id="grad1"
       inkscape:collect="always">
      <stop offset="0" style="stop-color:#0e7a69" />
      <stop offset="1" style="stop-color:#6b46c1" />
    </linearGradient>
  </defs>
  <metadata
     id="metadata1">
    <rdf:RDF>
      <cc:Work
         rdf:about="">
        <dc:format>image/svg+xml</dc:format>
        <dc:type
           rdf:resource="http://purl.org/dc/dcmitype/StillImage" />
        <dc:title>Logo</dc:title>
        <dc:creator>
          <cc:Agent>
            <dc:title>María López</dc:title>
          </cc:Agent>
        </dc:creator>
        <dc:date>2026-05-01</dc:date>
      </cc:Work>
    </rdf:RDF>
  </metadata>
  <g
     inkscape:label="Capa 1"
     inkscape:groupmode="layer"
     id="layer1">
    <!-- TODO: quitar el nombre del cliente antes de enviarlo -->
    <rect
       style="fill:url(#grad1);stroke:none"
       id="rect1"
       width="180"
       height="100"
       x="10"
       y="10"
       rx="12" />
    <path
       style="fill:#ffffff"
       d="m 40,90 30,-60 30,60 z"
       id="path1"
       sodipodi:nodetypes="cccc"
       inkscape:connector-curvature="0" />
    <image
       width="48"
       height="32"
       x="130"
       y="20"
       preserveAspectRatio="none"
       xlink:href="{data_uri('image/jpeg', photo)}"
       id="image1" />
    <text
       xml:space="preserve"
       style="font-size:12px;font-family:sans-serif;fill:#ffffff"
       x="110"
       y="95"
       id="text1"><tspan
         sodipodi:role="line"
         id="tspan1"
         x="110"
         y="95">ACME</tspan></text>
  </g>
</svg>
'''
    write('inkscape.svg', svg.encode('utf-8'))


def make_illustrator_svg():
    import base64
    pgf = base64.b64encode(b'%AI24_ZStandard_Data' + bytes(range(256)) * 4).decode()
    xmp = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmp:CreatorTool="Adobe Illustrator 28.0 (Macintosh)"
    xmp:CreateDate="2026-05-01T10:20:30+02:00">
   <dc:creator><rdf:Seq><rdf:li>María López</rdf:li></rdf:Seq></dc:creator>
  </rdf:Description>''').decode('utf-8')
    svg = f'''<?xml version="1.0" encoding="utf-8"?>
<!-- Generator: Adobe Illustrator 28.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [
	<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">
	<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">
	<!ENTITY ns_graphs "http://ns.adobe.com/Graphs/1.0/">
	<!ENTITY ns_vars "http://ns.adobe.com/Variables/1.0/">
	<!ENTITY ns_imrep "http://ns.adobe.com/ImageReplacement/1.0/">
	<!ENTITY ns_sfw "http://ns.adobe.com/SaveForWeb/1.0/">
	<!ENTITY ns_custom "http://ns.adobe.com/GenericCustomNamespace/1.0/">
	<!ENTITY ns_adobe_xpath "http://ns.adobe.com/XPath/1.0/">
]>
<svg version="1.1" id="Capa_1" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns:graph="&ns_graphs;"
	 xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px" width="160px"
	 height="100px" viewBox="0 0 160 100" style="enable-background:new 0 0 160 100;" xml:space="preserve">
<metadata>
	<sfw  xmlns="&ns_sfw;">
		<slices></slices>
		<sliceSourceBounds  bottomLeftOrigin="true" height="100" width="160" x="0" y="0"></sliceSourceBounds>
	</sfw>
{xmp}
</metadata>
<switch>
	<foreignObject requiredExtensions="&ns_ai;" x="0" y="0" width="1" height="1">
		<i:aipgfRef  xlink:href="#adobe_illustrator_pgf">
		</i:aipgfRef>
	</foreignObject>
	<g i:extraneous="self">
		<rect x="10" y="10" style="fill:#E63946;" width="140" height="80"/>
		<circle style="fill:#F1FAEE;" cx="80" cy="50" r="25"/>
	</g>
</switch>
<i:aipgf  id="adobe_illustrator_pgf" i:pgfEncoding="zstd/base64" i:pgfVersion="24">
	<![CDATA[{pgf}]]>
</i:aipgf>
</svg>
'''
    write('illustrator.svg', svg.encode('utf-8'))


def make_sketch_svgz():
    import gzip
    svg = '''<?xml version="1.0" encoding="UTF-8"?>
<svg width="24px" height="24px" viewBox="0 0 24 24" version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:sketch="http://www.bohemiancoding.com/sketch/ns">
    <!-- Generator: Sketch 99 (12345) - https://sketch.com -->
    <title>icon/user</title>
    <desc>Created with Sketch.</desc>
    <g id="Page-1" stroke="none" stroke-width="1" fill="none" fill-rule="evenodd" sketch:type="MSPage">
        <circle id="Oval" fill="#0E7A69" sketch:type="MSShapeGroup" cx="12" cy="8" r="4"></circle>
        <path d="M4,20 C4,16 8,14 12,14 C16,14 20,16 20,20 Z" id="Path" fill="#0E7A69" sketch:type="MSShapeGroup"></path>
    </g>
</svg>
'''
    write('sketch.svgz', gzip.compress(svg.encode('utf-8'), mtime=0))


# ---------------------------------------------------------------- ISO media: HEIF, AVIF, MP4, MOV

BMFF_XMP_UUID = bytes.fromhex('be7acfcb97a942e89c71999491e3afac')
BMFF_C2PA_UUID = bytes.fromhex('d8fec3d61b0e483c92975828877ec481')


def box(typ, payload):
    return struct.pack('>I', 8 + len(payload)) + typ + payload


def full_box(typ, version, flags, payload):
    return box(typ, bytes([version]) + flags.to_bytes(3, 'big') + payload)


def iter_boxes(data, start, end):
    o = start
    while o + 8 <= end:
        size, typ = struct.unpack('>I4s', data[o:o + 8])
        hdr = 8
        if size == 1:
            size, = struct.unpack('>Q', data[o + 8:o + 16])
            hdr = 16
        elif size == 0:
            size = end - o
        yield typ, o, o + size, o + hdr
        o += size


def children(data, start, end):
    return list(iter_boxes(data, start, end))


def c2pa_bmff(jumbf):
    """A C2PA manifest store in a top-level uuid box (C2PA embedding for BMFF files)."""
    return box(b'uuid', BMFF_C2PA_UUID + b'\0\0\0\0' + b'manifest\0' + struct.pack('>Q', 0) + jumbf)


def xmp_uuid(packet):
    return box(b'uuid', BMFF_XMP_UUID + packet)


def ffmpeg(*args):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', *args], check=True)


def split_annexb(b):
    """NAL units of an Annex B stream (split at 00 00 01 start codes)."""
    starts = []
    i = 0
    while i + 3 <= len(b):
        if b[i:i + 3] == b'\0\0\1':
            starts.append(i + 3)
            i += 3
        else:
            i += 1
    nals = []
    for k, s in enumerate(starts):
        e = starts[k + 1] - 3 if k + 1 < len(starts) else len(b)
        nals.append(b[s:e].rstrip(b'\0'))  # a NAL unit never ends in 0x00
    return nals


def unescape(b):
    out = bytearray()
    zeros = 0
    for x in b:
        if zeros >= 2 and x == 3:
            zeros = 0
            continue
        out.append(x)
        zeros = zeros + 1 if x == 0 else 0
    return bytes(out)


def nal_type(n):
    return (n[0] >> 1) & 0x3F


def hevc_still(img):
    """Encodes one picture with x265; returns its NAL units (without the encoder-info SEI)."""
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, 'in.png')
        out = os.path.join(d, 'out.hevc')
        img.save(src)
        ffmpeg('-i', src, '-frames:v', '1', '-c:v', 'libx265', '-pix_fmt', 'yuv420p',
               '-x265-params', 'log-level=error:info=0:frame-threads=1:pools=none', '-f', 'hevc', out)
        with open(out, 'rb') as f:
            return [n for n in split_annexb(f.read()) if nal_type(n) not in (39, 40)]


def hvcc(nals):
    """HEVCDecoderConfigurationRecord built from the VPS, SPS and PPS."""
    arrays = {t: [n for n in nals if nal_type(n) == t] for t in (32, 33, 34)}
    ptl = unescape(arrays[33][0][2:])[1:13]  # general profile, tier and level of the SPS
    out = bytes([1]) + ptl
    out += struct.pack('>HBBBBH', 0xF000, 0xFC, 0xFD, 0xF8, 0xF8, 0)  # 4:2:0, 8 bits
    out += bytes([0x0F, 3])  # one temporal layer, nested, 4-byte NAL lengths; 3 arrays
    for t in (32, 33, 34):
        out += bytes([0x80 | t]) + struct.pack('>H', len(arrays[t]))
        for n in arrays[t]:
            out += struct.pack('>H', len(n)) + n
    return out


def hevc_samples(nals):
    return b''.join(struct.pack('>I', len(n)) + n for n in nals if nal_type(n) < 32)


def infe(item_id, typ, name, content_type=None, flags=0):
    payload = struct.pack('>HH', item_id, 0) + typ + name.encode() + b'\0'
    if content_type:
        payload += content_type.encode() + b'\0'
    return full_box(b'infe', 2, flags, payload)


def camera_manifest():
    return manifest('Lookr Test Camera Co.', 'Lookr Camera Firmware', [
        cbor_assertion('c2pa.actions.v2', {'actions': [{'action': 'c2pa.created', 'digitalSourceType': IPTC + 'digitalCapture'}]}),
        json_assertion('stds.exif', {'@context': {'exif': 'http://ns.adobe.com/exif/1.0/'}, 'exif:GPSLatitude': '40,25.13N', 'exif:GPSLongitude': '3,42.21W'}),
        cbor_assertion('c2pa.hash.bmff.v3', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ])


def ai_video_manifest():
    return manifest('Lookr Test AI Inc.', 'Lookr Test Video Generator', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.created', 'digitalSourceType': IPTC + 'trainedAlgorithmicMedia', 'softwareAgent': {'name': 'Lookr Test Video Model'}},
        ]}),
        cbor_assertion('c2pa.hash.bmff.v3', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ])


def make_heic():
    """HEIC built box by box: rotated HEVC image, Exif, XMP, a thumbnail of another picture and C2PA before `meta`."""
    main = hevc_still(base_image(128, 96, seed=11))
    # The thumbnail shows a different picture (the photo before it was cropped).
    before = base_image(128, 96, seed=12)
    ImageDraw.Draw(before).text((10, 40), 'ANTES', fill=(255, 0, 0))
    thumb = hevc_still(before.resize((64, 48)))
    main_data = hevc_samples(main)
    thumb_data = hevc_samples(thumb)
    exif = struct.pack('>I', 6) + b'Exif\0\0' + camera_exif(None, little=False, with_thumb=False)

    ipco = box(b'ipco', b''.join([
        box(b'hvcC', hvcc(main)),
        full_box(b'ispe', 0, 0, struct.pack('>II', 128, 96)),
        box(b'hvcC', hvcc(thumb)),
        full_box(b'ispe', 0, 0, struct.pack('>II', 64, 48)),
        box(b'irot', b'\x01'),  # 90 degrees anticlockwise
        box(b'colr', b'nclx' + struct.pack('>HHHB', 1, 13, 6, 0x80)),
    ]))
    ipma = full_box(b'ipma', 0, 0, struct.pack('>I', 2)
                    + struct.pack('>HB', 1, 4) + bytes([0x81, 0x02, 0x85, 0x06])
                    + struct.pack('>HB', 4, 2) + bytes([0x83, 0x04]))
    iinf = full_box(b'iinf', 0, 0, struct.pack('>H', 4) + b''.join([
        infe(1, b'hvc1', 'Image'),
        infe(2, b'Exif', 'Exif'),
        infe(3, b'mime', 'XMP', 'application/rdf+xml'),
        infe(4, b'hvc1', 'Thumbnail'),
    ]))
    iref = full_box(b'iref', 0, 0, b''.join([
        box(b'thmb', struct.pack('>HHH', 4, 1, 1)),
        box(b'cdsc', struct.pack('>HHH', 2, 1, 1)),
        box(b'cdsc', struct.pack('>HHH', 3, 1, 1)),
    ]))
    hdlr = full_box(b'hdlr', 0, 0, b'\0\0\0\0pict' + b'\0' * 12 + b'\0')
    pitm = full_box(b'pitm', 0, 0, struct.pack('>H', 1))
    dinf = box(b'dinf', full_box(b'dref', 0, 0, struct.pack('>I', 1) + full_box(b'url ', 0, 1, b'')))

    def meta(locs):
        iloc = bytes([0x44, 0x00]) + struct.pack('>H', len(locs))
        for item_id, off, length in locs:
            iloc += struct.pack('>HHHII', item_id, 0, 1, off, length)
        return full_box(b'meta', 0, 0, hdlr + dinf + pitm + full_box(b'iloc', 0, 0, iloc) + iinf + iref + box(b'iprp', ipco + ipma))

    ftyp = box(b'ftyp', b'heic' + struct.pack('>I', 0) + b'mif1heic')
    c2pa = c2pa_bmff(store([camera_manifest()]))
    blobs = [(1, main_data), (2, exif), (3, CAMERA_XMP), (4, thumb_data)]
    start = len(ftyp) + len(c2pa) + len(meta([(i, 0, 0) for i, _ in blobs])) + 8
    locs = []
    for item_id, blob in blobs:
        locs.append((item_id, start, len(blob)))
        start += len(blob)
    write('photo.heic', ftyp + c2pa + meta(locs) + box(b'mdat', b''.join(b for _, b in blobs)))


def make_avif():
    img = base_image(96, 64, seed=13)
    buf = io.BytesIO()
    img.save(buf, 'AVIF', quality=60, exif=b'Exif\0\0' + camera_exif(None, with_thumb=False), xmp=CAMERA_XMP)
    write('photo.avif', buf.getvalue())

    # An AI picture with Content Credentials (after the image data, so nothing moves) and the GPS of the phone.
    buf = io.BytesIO()
    base_image(96, 64, seed=14).save(buf, 'AVIF', quality=60, exif=b'Exif\0\0' + camera_exif(None, with_thumb=False))
    m = manifest('Lookr Test AI Inc.', 'Lookr Test Generator', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.created', 'digitalSourceType': IPTC + 'trainedAlgorithmicMedia', 'softwareAgent': {'name': 'Lookr Test Model'}},
        ]}),
    ])
    write('c2pa-ai.avif', buf.getvalue() + c2pa_bmff(store([m])))


VIDEO_XMP = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmpDM="http://ns.adobe.com/xmp/1.0/DynamicMedia/"
    xmp:CreatorTool="Lookr Test Video Editor 2.0"
    xmpDM:shotLocation="Casa de María, Madrid">
   <dc:creator><rdf:Seq><rdf:li>María López</rdf:li></rdf:Seq></dc:creator>
  </rdf:Description>''')


def qt_string(typ, text):
    """QuickTime user data text atom: size, language code, text."""
    data = text.encode('utf-8')
    return box(typ, struct.pack('>HH', len(data), 0x15C7) + data)


def make_mp4():
    """MP4 with iTunes tags, 3GPP location, dates, a GPS metadata track, XMP and C2PA."""
    with tempfile.TemporaryDirectory() as d:
        srt = os.path.join(d, 'gps.srt')
        with open(srt, 'w') as f:
            f.write('1\n00:00:00,000 --> 00:00:00,500\nGPS5 lat=40.41680 lon=-3.70380\n\n'
                    '2\n00:00:00,500 --> 00:00:01,000\nGPS5 lat=40.41681 lon=-3.70381\n\n')
        out = os.path.join(d, 'v.mp4')
        ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
               '-i', srt, '-t', '1', '-map', '0:v', '-map', '1:a', '-map', '2:s',
               '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '10', '-threads', '1',
               '-c:a', 'aac', '-b:a', '48k', '-c:s', 'mov_text',
               '-metadata', 'title=Cumpleaños de Lucía', '-metadata', 'artist=María López',
               '-metadata', 'comment=token ' + FAKE_HF_TOKEN, '-metadata', 'location=+40.4168-003.7038/',
               '-metadata', 'creation_time=2026-05-01T10:20:30Z', '-metadata:s:s:0', 'handler_name=GoPro MET',
               '-movflags', '+faststart', out)
        with open(out, 'rb') as f:
            data = bytearray(f.read())
    # The subtitle track becomes a GoPro-style metadata track: only four-character codes change.
    moov = next(x for x in children(data, 0, len(data)) if x[0] == b'moov')
    for t, s, e, body in children(data, moov[3], moov[2]):
        if t != b'trak':
            continue
        mdia = next(x for x in children(data, body, e) if x[0] == b'mdia')
        hdlr = next(x for x in children(data, mdia[3], mdia[2]) if x[0] == b'hdlr')
        if data[hdlr[3] + 8:hdlr[3] + 12] in (b'sbtl', b'text'):
            data[hdlr[3] + 8:hdlr[3] + 12] = b'meta'
            minf = next(x for x in children(data, mdia[3], mdia[2]) if x[0] == b'minf')
            stbl = next(x for x in children(data, minf[3], minf[2]) if x[0] == b'stbl')
            stsd = next(x for x in children(data, stbl[3], stbl[2]) if x[0] == b'stsd')
            entry = stsd[3] + 8
            data[entry + 4:entry + 8] = b'gpmd'
    # XMP and Content Credentials after the media data, so that nothing moves.
    write('video.mp4', bytes(data) + xmp_uuid(VIDEO_XMP) + c2pa_bmff(store([ai_video_manifest()])))


def make_ai_prompt_mp4():
    """A video whose comment holds the generation settings (no XMP, no C2PA): the AI label must be added."""
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, 'v.mp4')
        ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=5', '-t', '1', '-c:v', 'libx264', '-preset', 'ultrafast',
               '-pix_fmt', 'yuv420p', '-threads', '1', '-metadata',
               'comment=a cat astronaut floating in space\nNegative prompt: blurry\nSteps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 1234567, Size: 96x64, Model: sd_xl_base_1.0',
               '-metadata', 'encoder=', out)
        with open(out, 'rb') as f:
            write('ai-prompt.mp4', f.read())


def make_mov():
    """iPhone-style MOV: Apple keys in moov/meta, QuickTime strings, XMP_, hidden padding, data after the end."""
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, 'v.mov')
        ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
               '-t', '1', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
               '-g', '10', '-threads', '1', '-c:a', 'aac', '-b:a', '48k',
               '-metadata', 'creation_time=2026-05-01T08:20:30Z', out)
        with open(out, 'rb') as f:
            data = f.read()
    top = children(data, 0, len(data))
    assert top[-1][0] == b'moov', 'moov must be last so that it can grow'
    _, ms, me, mb = top[-1]
    kids = children(data, mb, me)
    # Apple writes its keys in moov/meta, a plain container (no version and flags).
    keys = [
        ('com.apple.quicktime.location.ISO6709', '+40.4168-003.7038+650.000/'),
        ('com.apple.quicktime.make', 'Apple'),
        ('com.apple.quicktime.model', 'iPhone 15 Pro'),
        ('com.apple.quicktime.creationdate', '2026-05-01T10:20:30+0200'),
        ('com.apple.quicktime.software', '17.4.1'),
        ('com.apple.quicktime.content.identifier', '5F1C2D3E-AAAA-BBBB-CCCC-1234567890AB'),
        ('com.android.capture.fps', '30.000'),
    ]
    keys_box = full_box(b'keys', 0, 0, struct.pack('>I', len(keys)) + b''.join(
        struct.pack('>I', 8 + len(k)) + b'mdta' + k.encode() for k, _ in keys))
    ilst = box(b'ilst', b''.join(
        struct.pack('>I', 8 + 16 + len(v.encode())) + struct.pack('>I', i + 1)
        + box(b'data', struct.pack('>II', 1, 0) + v.encode()) for i, (_, v) in enumerate(keys)))
    apple_meta = box(b'meta', full_box(b'hdlr', 0, 0, b'\0\0\0\0mdta' + b'\0' * 12 + b'\0') + keys_box + ilst)
    extra_udta = b''.join([
        qt_string(b'\xa9xyz', '+40.4168-003.7038/'),
        qt_string(b'\xa9mak', 'Apple'),
        qt_string(b'\xa9mod', 'iPhone 15 Pro'),
        box(b'XMP_', VIDEO_XMP),
        box(b'free', b'serial=DNPX1234567;owner=maria\0\0\0\0'),
    ])
    out = b''
    for t, s, e, body in kids:
        if t == b'udta':
            out += box(b'udta', data[body:e] + extra_udta)
        else:
            out += data[s:e]
    out += apple_meta
    trailing = b'PK\x03\x04' + b'notas.txt: la llave esta debajo del felpudo'
    write('iphone.mov', data[:ms] + box(b'moov', out) + trailing)


# ---------------------------------------------------------------- files that are only inspected

OTHER = os.path.join(OUT, 'other')
FAKE_OPENAI_KEY = 'sk-' + 'proj-' + 'FAKEkeyForLookrTests' + '0123456789' + 'abcdef'


def write_other(name, data):
    os.makedirs(OTHER, exist_ok=True)
    with open(os.path.join(OTHER, name), 'wb') as f:
        f.write(data)
    print(f'other/{name:22s} {len(data):8d} bytes')


def small_jpeg(seed=3, size=(48, 36)):
    return jpeg_bytes(base_image(*size, seed=seed))


def pdf_hex(text):
    return b'<' + (b'\xfe\xff' + text.encode('utf-16-be')).hex().upper().encode() + b'>'


def pdf_literal(text):
    out = b'('
    for ch in text.encode('latin-1'):
        if ch in b'()\\':
            out += b'\\' + bytes([ch])
        elif ch >= 0x80:
            out += b'\\%03o' % ch
        else:
            out += bytes([ch])
    return out + b')'


def make_pdf(javascript=True):
    """A PDF with what PDFs usually reveal. Without `javascript`, it is the example the app offers."""
    import zlib
    jpeg = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    w, h = Image.open(io.BytesIO(jpeg)).size
    xmp = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <dc:creator><rdf:Seq><rdf:li>Mar\u00eda L\u00f3pez</rdf:li></rdf:Seq></dc:creator>
   <xmp:CreatorTool>Microsoft\u00ae Word para Microsoft 365</xmp:CreatorTool>
   <xmp:CreateDate>2026-05-01T10:20:30+02:00</xmp:CreateDate>
   <pdf:Producer>Microsoft\u00ae Word para Microsoft 365</pdf:Producer>
  </rdf:Description>''')
    old_info = (b'12 0 obj << /Author (Luc\\355a G\\363mez) /Producer (Old Producer 1.0) /CreationDate (D:20250101090000Z) >> endobj')
    objstm_body = b'12 0 ' + old_info[len(b'12 0 obj '):-len(b' endobj')]
    first = len(b'12 0 ')
    objstm = zlib.compress(objstm_body)
    content = b'q 200 0 0 150 50 500 cm /Im1 Do Q'
    objs = {
        1: b'<< /Type /Catalog /Pages 2 0 R /Metadata 7 0 R /Names << /EmbeddedFiles << /Names [(notas.txt) 9 0 R] >> >> ' +
           (b'/OpenAction << /S /JavaScript /JS (app.alert\\(1\\);) >> ' if javascript else b'') + b'>>',
        2: b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> /Annots [6 0 R] >>',
        4: b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream',
        5: b'<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n' % (w, h, len(jpeg)) + jpeg + b'\nendstream',
        6: b'<< /Type /Annot /Subtype /Text /Rect [10 10 30 30] /T ' + pdf_literal('Juan P\u00e9rez') +
           b' /Contents (Revisa C:\\\\Users\\\\maria\\\\Desktop\\\\factura.pdf) /M (D:20260502090000Z) >>',
        7: b'<< /Type /Metadata /Subtype /XML /Length %d >>\nstream\n' % len(xmp) + xmp + b'\nendstream',
        8: b'<< /Type /EmbeddedFile /Length 7 >>\nstream\nsecreto\nendstream',
        9: b'<< /Type /Filespec /F (notas.txt) /UF (notas.txt) /EF << /F 8 0 R >> >>',
        10: b'<< /Type /ObjStm /N 1 /First %d /Filter /FlateDecode /Length %d >>\nstream\n' % (first, len(objstm)) + objstm + b'\nendstream',
        11: b'<< /Title ' + pdf_literal('Cumplea\u00f1os de Luc\u00eda') + b' /Author ' + pdf_hex('Mar\u00eda L\u00f3pez') +
            b' /Creator (Microsoft\\256 Word para Microsoft 365) /Producer 13 0 R /CreationDate (D:20260501102030+02\'00\') '
            b'/ModDate (D:20260502090000+02\'00\') /Company (Fotos Mar\\355a SL) >>',
        13: b'(Microsoft\\256 Word para Microsoft 365)',
    }
    out = b'%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'
    offsets = {}
    for n in sorted(objs):
        offsets[n] = len(out)
        out += b'%d 0 obj\n' % n + objs[n] + b'\nendobj\n'
    xref = len(out)
    size = max(objs) + 1
    out += b'xref\n0 %d\n0000000000 65535 f \n' % size
    for n in range(1, size):
        out += b'%010d 00000 n \n' % offsets[n] if n in offsets else b'0000000000 65535 f \n'
    out += b'trailer\n<< /Size %d /Root 1 0 R /Info 11 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (size, xref)
    return out


def zip_bytes(files, comment=b'', stored_first=None):
    import zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        if stored_first:
            z.writestr(zipfile.ZipInfo(stored_first[0], date_time=(2026, 5, 1, 10, 20, 30)), stored_first[1], compress_type=zipfile.ZIP_STORED)
        for name, data in files.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 5, 1, 10, 20, 30) if 'Desktop' not in name else (2026, 5, 3, 18, 2, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data.encode() if isinstance(data, str) else data)
        z.comment = comment
    return buf.getvalue()


XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
CORE = XML + ('<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
              'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
              'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Cumplea\u00f1os de Luc\u00eda</dc:title>'
              '<dc:creator>Mar\u00eda L\u00f3pez</dc:creator><cp:lastModifiedBy>Juan P\u00e9rez</cp:lastModifiedBy><cp:revision>7</cp:revision>'
              '<dcterms:created xsi:type="dcterms:W3CDTF">2026-05-01T08:20:30Z</dcterms:created>'
              '<dcterms:modified xsi:type="dcterms:W3CDTF">2026-05-02T07:00:00Z</dcterms:modified></cp:coreProperties>')


def rels(*targets):
    body = ''.join(f'<Relationship Id="rId{i + 1}" Type="{t}" Target="{target}"{mode}/>' for i, (t, target, mode) in enumerate(targets))
    return XML + f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{body}</Relationships>'


def make_docx():
    camera = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
    files = {
        '[Content_Types].xml': XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        '_rels/.rels': rels((r + 'officeDocument', 'word/document.xml', ''),
                            ('http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml', ''),
                            (r + 'extended-properties', 'docProps/app.xml', ''),
                            ('http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail', 'docProps/thumbnail.jpeg', '')),
        'word/document.xml': XML + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        '<w:p><w:r><w:t>Fiesta el s\u00e1bado.</w:t></w:r></w:p>'
        '<w:p><w:ins w:id="1" w:author="Juan P\u00e9rez" w:date="2026-05-02T09:00:00Z"><w:r><w:t>Trae la tarta.</w:t></w:r></w:ins></w:p>'
        '</w:body></w:document>',
        'word/_rels/document.xml.rels': rels((r + 'image', 'media/image1.jpeg', ''), (r + 'comments', 'comments.xml', ''), (r + 'settings', 'settings.xml', '')),
        'word/comments.xml': XML + '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:comment w:id="0" w:author="Mar\u00eda L\u00f3pez" w:date="2026-05-01T10:30:00Z" w:initials="ML"><w:p><w:r><w:t>\u00bfSeguro?</w:t></w:r></w:p></w:comment>'
        '<w:comment w:id="1" w:author="Mar\u00eda L\u00f3pez" w:date="2026-05-01T10:31:00Z" w:initials="ML"><w:p><w:r><w:t>Vale.</w:t></w:r></w:p></w:comment></w:comments>',
        'word/people.xml': XML + '<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">'
        '<w15:person w15:author="Mar\u00eda L\u00f3pez"><w15:presenceInfo w15:providerId="AD" w15:userId="S::maria.lopez@empresa.invalid::5f1c2d3e-aaaa-bbbb-cccc-1234567890ab"/></w15:person></w15:people>',
        'word/settings.xml': XML + '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:attachedTemplate r:id="rId1"/></w:settings>',
        'word/_rels/settings.xml.rels': rels((r + 'attachedTemplate', 'file:///C:\\Users\\maria\\AppData\\Roaming\\Microsoft\\Templates\\Normal.dotm', ' TargetMode="External"')),
        'word/media/image1.jpeg': camera,
        'docProps/core.xml': CORE,
        'docProps/app.xml': XML + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
        'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Template>Normal.dotm</Template><TotalTime>42</TotalTime>'
        '<Pages>1</Pages><Words>6</Words><Application>Microsoft Office Word</Application><Company>Fotos Mar\u00eda SL</Company><AppVersion>16.0000</AppVersion></Properties>',
        'docProps/custom.xml': XML + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" '
        'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
        '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Cliente"><vt:lpwstr>Luc\u00eda G\u00f3mez</vt:lpwstr></property></Properties>',
        'docProps/thumbnail.jpeg': small_jpeg(),
    }
    write_other('report.docx', zip_bytes(files))


def make_xlsm():
    files = {
        '[Content_Types].xml': XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="xml" ContentType="application/xml"/><Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>',
        'xl/workbook.xml': XML + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:x15ac="http://schemas.microsoft.com/office/spreadsheetml/2010/11/ac">'
        '<mc:AlternateContent><mc:Choice Requires="x15"><x15ac:absPath url="C:\\Users\\maria\\Documents\\Presupuestos\\"/></mc:Choice></mc:AlternateContent>'
        '<sheets><sheet name="Gastos" sheetId="1"/></sheets></workbook>',
        'xl/sharedStrings.xml': XML + '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Clave de mapas</t></si>'
        f'<si><t>{FAKE_GOOGLE_KEY}</t></si></sst>',
        'xl/comments1.xml': XML + '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Mar\u00eda L\u00f3pez</author></authors>'
        '<commentList><comment ref="A1" authorId="0"><text><t>Revisar</t></text></comment></commentList></comments>',
        'xl/persons/person.xml': XML + '<personList xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments">'
        '<person displayName="Mar\u00eda L\u00f3pez" id="{5F1C2D3E-AAAA-BBBB-CCCC-1234567890AB}" userId="maria.lopez@empresa.invalid" providerId="AD"/></personList>',
        'xl/externalLinks/_rels/externalLink1.xml.rels': rels(('http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath',
                                                             'file:///C:\\Users\\maria\\Documents\\Ventas%202026.xlsx', ' TargetMode="External"')),
        'xl/vbaProject.bin': b'\xd0\xcf\x11\xe0' + b'\0' * 60,
        'docProps/core.xml': CORE,
    }
    write_other('budget.xlsm', zip_bytes(files))


def make_odt():
    files = {
        'META-INF/manifest.xml': XML + '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"/>',
        'meta.xml': XML + '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3"><office:meta>'
        '<meta:initial-creator>Mar\u00eda L\u00f3pez</meta:initial-creator><dc:creator>Juan P\u00e9rez</dc:creator>'
        '<meta:creation-date>2026-05-01T10:20:30.123</meta:creation-date><dc:date>2026-05-02T09:00:00</dc:date>'
        '<meta:printed-by>Mar\u00eda L\u00f3pez</meta:printed-by><meta:editing-cycles>5</meta:editing-cycles><meta:editing-duration>PT42M</meta:editing-duration>'
        '<meta:generator>LibreOffice/24.8.2.1$Linux_X86_64 LibreOffice_project/0f794b6e29741098670a3b95d60478a65d05ef13</meta:generator>'
        '<meta:template xlink:type="simple" xlink:actuate="onRequest" xlink:title="Carta" xlink:href="file:///home/maria/Plantillas/Carta.ott"/>'
        '<meta:user-defined meta:name="Cliente">Luc\u00eda G\u00f3mez</meta:user-defined></office:meta></office:document-meta>',
        'content.xml': XML + '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:body><office:text>'
        '<text:p>Hola<office:annotation><dc:creator>Mar\u00eda L\u00f3pez</dc:creator><dc:date>2026-05-01T10:30:00</dc:date><text:p>Revisar</text:p></office:annotation></text:p>'
        '<text:tracked-changes><text:changed-region text:id="ct1"><text:insertion><office:change-info><dc:creator>Juan P\u00e9rez</dc:creator>'
        '<dc:date>2026-05-02T09:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes>'
        '</office:text></office:body></office:document-content>',
        'Basic/Standard/Module1.xml': XML + '<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1">Sub Main\nEnd Sub</script:module>',
        'Thumbnails/thumbnail.png': png_bytes_small(),
    }
    write_other('notes.odt', zip_bytes(files, stored_first=('mimetype', b'application/vnd.oasis.opendocument.text')))


def png_bytes_small():
    buf = io.BytesIO()
    base_image(40, 30, seed=5).save(buf, 'PNG')
    return buf.getvalue()


def make_archive_zip():
    camera = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    apple_double = (b'\x00\x05\x16\x07\x00\x02\x00\x00Mac OS X        \x00\x02' + b'\0' * 40 + b'ATTR' +
                    b'com.apple.quarantine\x000081;6655a1b2;Safari;' + b'\0' * 8 +
                    b'com.apple.metadata:kMDItemWhereFroms\x00bplist00\xa2\x01\x02_\x10'
                    b'https://drive.google.com/file/d/FAKEfileIdForLookrTests123/view')
    files = {
        'Users/maria/Desktop/fotos/IMG_2041.jpg': camera,
        '__MACOSX/Users/maria/Desktop/fotos/._IMG_2041.jpg': apple_double,
        'Users/maria/Desktop/.DS_Store': b'\0\0\0\1Bud1' + b'\0' * 32 + 'IMG_2041.jpg'.encode('utf-16-be'),
        'proyecto/.env': f'ANTHROPIC_API_KEY={FAKE_ANTHROPIC_KEY}\nDEBUG=1\n',
        'proyecto/notas.txt': 'Copia en /home/maria/backups\n',
    }
    write_other('archive.zip', zip_bytes(files, comment='Fotos del cumplea\u00f1os de Mar\u00eda'.encode()))


def id3_frame(fid, data):
    return fid.encode() + struct.pack('>I', len(data)) + b'\0\0' + data


def id3_text(fid, text):
    return id3_frame(fid, b'\x01\xff\xfe' + text.encode('utf-16-le'))


def syncsafe(n):
    return bytes([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127])


def make_mp3():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, 'a.mp3')
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-c:a', 'libmp3lame', '-b:a', '32k',
               '-id3v2_version', '0', '-write_id3v1', '0', '-write_xing', '0', '-map_metadata', '-1', path)
        audio = open(path, 'rb').read()
    frames = b''.join([
        id3_text('TIT2', 'Cumplea\u00f1os de Luc\u00eda'),
        id3_text('TPE1', 'Mar\u00eda L\u00f3pez'),
        id3_text('TALB', 'Grabaciones caseras'),
        id3_text('TYER', '2026'),
        id3_text('TSSE', 'Lavf60.16.100'),
        id3_frame('COMM', b'\x01spa\xff\xfe\0\0' + ('token ' + FAKE_HF_TOKEN).encode('utf-16-le')),
        id3_frame('TXXX', b'\x01\xff\xfeL\0u\0g\0a\0r\0\0\0\xff\xfe' + 'Casa de Mar\u00eda, Madrid'.encode('utf-16-le')),
        id3_frame('APIC', b'\x00image/jpeg\x00\x03\x00' + small_jpeg(seed=9)),
        id3_frame('PRIV', b'WM/MediaClassPrimaryID\x00' + bytes(range(16))),
        id3_frame('POPM', b'maria.lopez@fotos-maria.invalid\x00\xff\x00\x00\x00\x04'),
    ])
    padding = b'\0' * 64
    tag = b'ID3\x03\x00\x00' + syncsafe(len(frames) + len(padding)) + frames + padding

    def field(text, n):
        return text.encode('latin-1')[:n].ljust(n, b'\0')
    v1 = b'TAG' + field('Cumplea\u00f1os de Luc\u00eda', 30) + field('Mar\u00eda L\u00f3pez', 30) + field('Grabaciones caseras', 30) + b'2026' + field('Para Luc\u00eda', 28) + b'\0\x01\x0c'
    write_other('song.mp3', tag + audio + v1)


def make_tagged_audio():
    with tempfile.TemporaryDirectory() as tmp:
        cover = os.path.join(tmp, 'cover.jpg')
        with open(cover, 'wb') as f:
            f.write(small_jpeg(seed=11))
        meta = ['-metadata', 'title=Cumplea\u00f1os de Luc\u00eda', '-metadata', 'artist=Mar\u00eda L\u00f3pez',
                '-metadata', 'comment=Grabado en casa de Mar\u00eda', '-metadata', 'date=2026-05-01']
        out = os.path.join(tmp, 'audio.flac')
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-i', cover, '-map', '0:a', '-map', '1:v', '-c:a', 'flac',
               '-c:v', 'copy', '-disposition:v', 'attached_pic', *meta, '-metadata', 'location=+40.4168-003.7038/', out)
        write_other('audio.flac', open(out, 'rb').read())
        out = os.path.join(tmp, 'voice.ogg')
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'libopus', *meta, out)
        write_other('voice.ogg', open(out, 'rb').read())
        out = os.path.join(tmp, 'recording.wav')
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1', '-c:a', 'pcm_s16le', *meta, '-write_bext', '1',
               '-metadata', 'description=Ensayo en el sal\u00f3n', '-metadata', 'originator=ZOOM H6', '-metadata', 'originator_reference=H6-SN-0042',
               '-metadata', 'origination_date=2026-05-01', '-metadata', 'origination_time=10:20:30', out)
        write_other('recording.wav', open(out, 'rb').read())
        out = os.path.join(tmp, 'screen.mkv')
        ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=5', '-t', '0.4', '-c:v', 'mpeg4', '-metadata', 'title=Pantalla de Mar\u00eda',
               '-metadata', 'artist=Mar\u00eda L\u00f3pez', '-metadata', 'comment=Grabaci\u00f3n del cumple', '-metadata', 'creation_time=2026-05-01T10:20:30Z',
               '-metadata:s:v:0', 'title=C\u00e1mara de Mar\u00eda', '-attach', cover, '-metadata:s:t', 'mimetype=image/jpeg', out)
        write_other('screen.mkv', open(out, 'rb').read())


def make_tiff():
    """A real TIFF image (uncompressed strips) with EXIF and GPS tags in its own IFDs."""
    w, h = 64, 48
    pixels = base_image(w, h, seed=7).tobytes()

    def build(strip_offset):
        ifd0 = [(256, SHORT, [w]), (257, SHORT, [h]), (258, SHORT, [8, 8, 8]), (259, SHORT, [1]), (262, SHORT, [2]),
                (271, ASCII, 'Canon'), (272, ASCII, 'Canon EOS R6'), (273, LONG, [strip_offset]), (277, SHORT, [3]),
                (278, SHORT, [h]), (279, LONG, [len(pixels)]), (284, SHORT, [1]), (315, ASCII, 'Mar\u00eda L\u00f3pez')]
        gps = [(1, ASCII, 'N'), (2, RATIONAL, [(40, 1), (25, 1), (78, 10)]), (3, ASCII, 'W'), (4, RATIONAL, [(3, 1), (42, 1), (126, 10)])]
        return build_tiff(ifd0, exif=[(0x9003, ASCII, '2026:05:01 10:20:30')], gps=gps)
    head = build(0)
    write_other('scan.tif', build(len(head)) + pixels)


def ole_propset(fmtid, props, codepage=1252):
    items = [(1, 2, codepage)] + props
    body = b''
    table = []
    head = 8 + 8 * len(items)
    for pid, vt, val in items:
        table.append(struct.pack('<II', pid, head + len(body)))
        if vt == 2:
            body += struct.pack('<Ih', 2, val) + b'\0\0'
        elif vt == 3:
            body += struct.pack('<Ii', 3, val)
        elif vt == 0x1E:
            s = val.encode('cp1252') + b'\0'
            body += struct.pack('<II', 0x1E, len(s)) + s + b'\0' * ((4 - len(s) % 4) % 4)
        elif vt == 0x40:
            import datetime
            ft = int((val - datetime.datetime(1601, 1, 1, tzinfo=datetime.timezone.utc)).total_seconds() * 10_000_000)
            body += struct.pack('<IQ', 0x40, ft)
    section = struct.pack('<II', head + len(body), len(items)) + b''.join(table) + body
    return struct.pack('<HHI', 0xFFFE, 0, 0x00020006) + b'\0' * 16 + struct.pack('<I', 1) + uuidlib.UUID(fmtid).bytes_le + struct.pack('<I', 48) + section


def cfb(entries):
    """A compound file with the given root entries: (name, bytes) streams or (name, None) storages."""
    SECT, MINI, CUTOFF = 512, 64, 4096
    END, FREE, FATSECT = 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFD
    mini, mini_fat, big, dirents = b'', [], [], []
    for name, data in entries:
        if data is None:
            dirents.append((name, 1, END, 0))
        elif len(data) < CUTOFF:
            start, n = len(mini) // MINI, (len(data) + MINI - 1) // MINI
            mini_fat += [start + i + 1 for i in range(n - 1)] + [END]
            mini += data.ljust(n * MINI, b'\0')
            dirents.append((name, 2, start, len(data)))
        else:
            big.append((name, data))
            dirents.append((name, 2, None, len(data)))
    n_dir = (len(dirents) + 1 + 3) // 4
    sectors = []  # (kind, bytes)
    fat = [FATSECT]
    pos = 1

    def chain(n):
        nonlocal pos
        start = pos
        for i in range(n):
            fat.append(pos + 1 if i < n - 1 else END)
            pos += 1
        return start
    dir_start = chain(n_dir)
    minifat_bytes = b''.join(struct.pack('<I', x) for x in mini_fat).ljust(SECT * max(1, (len(mini_fat) * 4 + SECT - 1) // SECT), b'\xff')
    minifat_start = chain(len(minifat_bytes) // SECT)
    mini_padded = mini.ljust(((len(mini) + SECT - 1) // SECT) * SECT, b'\0')
    mini_start = chain(len(mini_padded) // SECT) if mini else END
    big_starts = {}
    big_bytes = b''
    for name, data in big:
        padded = data.ljust(((len(data) + SECT - 1) // SECT) * SECT, b'\0')
        big_starts[name] = chain(len(padded) // SECT)
        big_bytes += padded

    def dirent(name, typ, start, size, right=FREE, child=FREE):
        enc = (name.encode('utf-16-le') + b'\0\0') if name else b''
        return (enc.ljust(64, b'\0') + struct.pack('<HBB', len(enc), typ, 1) + struct.pack('<III', FREE, right, child) +
                b'\0' * 16 + b'\0' * 4 + b'\0' * 16 + struct.pack('<III', start, size, 0))
    d = dirent('Root Entry', 5, mini_start, len(mini), child=1 if dirents else FREE)
    for i, (name, typ, start, size) in enumerate(dirents):
        right = i + 2 if i + 1 < len(dirents) else FREE
        d += dirent(name, typ, big_starts.get(name, start) if start is None else start, size, right=right)
    d = d.ljust(n_dir * SECT, b'\0')
    for k in range(len(dirents) + 1, n_dir * 4):
        d = d[:k * 128 + 66] + b'\0' + d[k * 128 + 67:]
    fat_bytes = b''.join(struct.pack('<I', x) for x in fat).ljust(SECT, b'\xff')
    header = (bytes.fromhex('D0CF11E0A1B11AE1') + b'\0' * 16 + struct.pack('<HHHHH', 0x3E, 3, 0xFFFE, 9, 6) + b'\0' * 6 +
              struct.pack('<IIIIIIIII', 0, 1, dir_start, 0, CUTOFF, minifat_start, len(minifat_bytes) // SECT, END, 0) +
              struct.pack('<I', 0) + b'\xff' * (109 * 4 - 4))
    assert len(header) == 512
    return header + fat_bytes + d + minifat_bytes + mini_padded + big_bytes


def make_doc():
    import datetime
    utc = datetime.timezone.utc
    summary = ole_propset('F29F85E0-4FF9-1068-AB91-08002B27B3D9', [
        (2, 0x1E, 'Cumplea\u00f1os de Luc\u00eda'), (4, 0x1E, 'Mar\u00eda L\u00f3pez'), (7, 0x1E, 'Normal.dotm'), (8, 0x1E, 'Juan P\u00e9rez'),
        (12, 0x40, datetime.datetime(2026, 5, 1, 8, 20, 30, tzinfo=utc)), (13, 0x40, datetime.datetime(2026, 5, 2, 7, 0, tzinfo=utc)),
        (14, 3, 1), (18, 0x1E, 'Microsoft Office Word')])
    docsum = ole_propset('D5CDD502-2E9C-101B-9397-08002B2CF9AE', [(14, 0x1E, 'Luc\u00eda G\u00f3mez'), (15, 0x1E, 'Fotos Mar\u00eda SL')])
    word = (b'\xec\xa5' + b'\0' * 510 + 'C:\\Users\\maria\\Documents\\cumple.doc'.encode('utf-16-le')).ljust(5000, b'\0')
    data = cfb([('\x05SummaryInformation', summary), ('\x05DocumentSummaryInformation', docsum), ('WordDocument', word),
                ('1Table', b'\0' * 100), ('Macros', None)])
    write_other('legacy.doc', data)


def make_text_files():
    eml = ('Return-Path: <maria.lopez@fotos-maria.invalid>\r\n'
           'Received: from [192.168.1.23] (85-50-12-34.static.example.net [85.50.12.34])\r\n\tby smtp.fotos-maria.invalid with ESMTPSA; Fri, 01 May 2026 10:20:30 +0200\r\n'
           'From: =?UTF-8?Q?Mar=C3=ADa_L=C3=B3pez?= <maria.lopez@fotos-maria.invalid>\r\n'
           'To: Juan <juan.perez@fotos-maria.invalid>\r\n'
           'Subject: =?UTF-8?B?' + __import__('base64').b64encode('Cumplea\u00f1os de Luc\u00eda'.encode()).decode() + '?=\r\n'
           'Date: Fri, 01 May 2026 10:20:30 +0200\r\nMessage-ID: <5f1c2d3e@fotos-maria.invalid>\r\nX-Mailer: Apple Mail (2.3774.600.62)\r\n'
           'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n'
           f'Hola Juan, la clave de mapas es {FAKE_GOOGLE_KEY}. Las fotos est\u00e1n en C:\\Users\\maria\\Pictures\\cumple.\r\n')
    write_other('mail.eml', eml.encode())
    env = f'# Produccion\nOPENAI_API_KEY={FAKE_OPENAI_KEY}\nGOOGLE_MAPS_KEY={FAKE_GOOGLE_KEY}\nBACKUP_DIR=/home/maria/backups\n'
    write_other('settings.env', env.encode())
    exe = bytearray(b'MZ' + b'\x90\0' + b'\0' * 56 + struct.pack('<I', 0x80))
    exe += b'\0' * (0x80 - len(exe)) + b'PE\0\0' + b'\x4c\x01' + b'\0' * 18
    exe += b'This program cannot be run in DOS mode.\0'
    exe += b'C:\\Users\\maria\\source\\repos\\Cumple\\obj\\Release\\Cumple.pdb\0' + b'\0' * 64
    write_other('holiday.jpg', bytes(exe))


def make_tarballs():
    """A tar made on a Mac: owner names, dates, and the extended attributes that say where a file
    was downloaded from (pax headers, as macOS's tar writes them)."""
    import base64
    import gzip
    import tarfile
    camera = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    where_froms = b'bplist00\xa2\x01\x02_\x10' + b'https://drive.google.com/file/d/FAKEfileIdForLookrTests123/view'
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w', format=tarfile.PAX_FORMAT) as t:
        for name, data, mtime in [('cumple/fotos/IMG_2041.jpg', camera, 1777623630), ('cumple/notas.txt', b'Fiesta\n', 1777796520),
                                  ('cumple/.env', f'HF_TOKEN={FAKE_HF_TOKEN}\n'.encode(), 1777796520)]:
            info = tarfile.TarInfo(name)
            info.size, info.mtime, info.uname, info.gname, info.uid, info.gid = len(data), mtime, 'maria', 'staff', 501, 20
            if name.endswith('.jpg'):
                info.pax_headers = {
                    'LIBARCHIVE.xattr.com.apple.metadata:kMDItemWhereFroms': base64.b64encode(where_froms).decode(),
                    'LIBARCHIVE.xattr.com.apple.quarantine': base64.b64encode(b'0081;6655a1b2;Safari;').decode(),
                }
            t.addfile(info, io.BytesIO(data))
    write_other('archive.tar', buf.getvalue())
    gz = io.BytesIO()
    with gzip.GzipFile(filename='archive.tar', mode='wb', fileobj=gz, mtime=1777623630) as g:
        g.write(buf.getvalue())
    write_other('archive.tar.gz', gz.getvalue())


EXAMPLES = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'examples')


# ---------------------------------------------------------------- the app's examples

def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def gradient(stops, t):
    for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
        if t <= t1:
            return lerp(c0, c1, (t - t0) / (t1 - t0) if t1 > t0 else 0)
    return stops[-1][1]


def ridge(W, base, amp, waves, phase):
    pts = []
    for x in range(0, W + 1, 4):
        u = x / W
        y = base
        for i, (f, a) in enumerate(waves):
            y -= amp * a * math.sin(u * f * math.pi * 2 + phase * (i + 1.7))
        pts.append((x, y))
    return pts


def landscape(w, h, wide=False):
    S = 2
    W, H = w * S, h * S
    img = Image.new('RGB', (W, H))
    d = ImageDraw.Draw(img)
    horizon = round(H * 0.64)
    sky = [(0.0, (30, 36, 92)), (0.32, (86, 62, 138)), (0.62, (214, 112, 132)), (1.0, (255, 196, 128))]
    for y in range(horizon):
        d.line([(0, y), (W, y)], fill=gradient(sky, y / horizon))
    # Water: the sky upside down, a little darker.
    for y in range(horizon, H):
        t = (y - horizon) / (H - horizon)
        c = gradient(sky, 1 - t * 0.9)
        d.line([(0, y), (W, y)], fill=lerp(c, (24, 22, 60), 0.35 + t * 0.4))

    # The sun and its glow.
    sx, sy, r = W * 0.63, horizon - H * 0.075, H * 0.075
    glow = Image.new('L', (W, H), 0)
    gd = ImageDraw.Draw(glow)
    gd.ellipse((sx - r * 3.2, sy - r * 3.2, sx + r * 3.2, sy + r * 3.2), fill=120)
    glow = glow.filter(ImageFilter.GaussianBlur(r * 1.4))
    img = Image.composite(Image.new('RGB', (W, H), (255, 214, 150)), img, glow)
    d = ImageDraw.Draw(img)
    d.ellipse((sx - r, sy - r, sx + r, sy + r), fill=(255, 236, 190))

    # Mountains, far to near.
    layers = [
        (horizon - H * 0.10, H * 0.10, [(1.3, 0.9), (3.1, 0.35), (7.0, 0.12)], 0.4, (178, 102, 138)),
        (horizon - H * 0.03, H * 0.12, [(0.9, 0.8), (2.4, 0.4), (5.3, 0.15)], 2.1, (118, 66, 120)),
        (horizon + H * 0.005, H * 0.07, [(1.7, 0.7), (4.6, 0.3), (11.0, 0.08)], 4.3, (66, 44, 92)),
    ]
    for base, amp, waves, phase, color in layers:
        pts = [(x, min(y, horizon)) for x, y in ridge(W, base, amp, waves, phase)]
        d.polygon(pts + [(W, horizon + 2), (0, horizon + 2)], fill=color)

    # The sun on the water.
    for i in range(11):
        y = horizon + 5 * S + (i ** 1.45) * (H - horizon) / 34
        half = r * (1.05 - i * 0.05) * (0.55 + 0.45 * abs(math.sin(i * 1.9 + 0.4)))
        off = r * 0.18 * math.sin(i * 2.3)
        d.rounded_rectangle((sx - half + off, y, sx + half + off, y + (1.6 + i * 0.18) * S), radius=S, fill=lerp((255, 224, 176), (150, 96, 130), i / 11))

    # Shore and pines in front.
    shore = ridge(W, H * 0.9, H * 0.04, [(0.8, 0.9), (2.2, 0.3)], 1.3)
    d.polygon(shore + [(W, H), (0, H)], fill=(22, 18, 44))
    trees = [(0.06, 0.30), (0.12, 0.22), (0.17, 0.27), (0.85, 0.24), (0.91, 0.32), (0.965, 0.26)]
    if wide:
        trees += [(0.40, 0.18)]
    for tx, th in trees:
        x = tx * W
        top = H * (0.9 - th)
        bottom = H * 0.95
        for k in range(6):
            yy = top + (bottom - top) * k / 6
            half = (bottom - top) * (0.07 + k * 0.035)
            d.polygon([(x, yy), (x - half, yy + (bottom - top) * 0.28), (x + half, yy + (bottom - top) * 0.28)], fill=(18, 14, 38))
    if wide:
        # Someone who was cropped out of the final photo.
        px, py = W * 0.30, H * 0.80
        d.ellipse((px - 7 * S, py - 34 * S, px + 7 * S, py - 20 * S), fill=(18, 14, 38))
        d.rounded_rectangle((px - 10 * S, py - 20 * S, px + 10 * S, py + 14 * S), radius=6 * S, fill=(18, 14, 38))
    return img.resize((w, h), Image.LANCZOS)


def make_examples():
    """The examples on Lookr's home page. The photo is drawn here (an evening lake), so it is ours to publish."""
    # EXIF orientation 6: the pixels are stored turned a quarter to the left, and viewers turn them back.
    photo = landscape(640, 480).rotate(90, expand=True)
    before = landscape(800, 600, wide=True).rotate(90, expand=True)
    data = camera_jpeg(photo, before)
    with open(os.path.join(EXAMPLES, 'camera.jpg'), 'wb') as f:
        f.write(data)
    print(f'{"examples/camera.jpg":28s} {len(data):8d} bytes')
    for name in ('ai-comfyui.png', 'c2pa-edit.webp'):
        with open(os.path.join(OUT, name), 'rb') as src, open(os.path.join(EXAMPLES, name), 'wb') as dst:
            dst.write(src.read())


def make_m4a():
    """A voice memo: AAC in an MP4 with only sound (an M4A), with a title, an author and a place."""
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, 'voice.m4a')
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'aac', '-b:a', '32k', '-metadata', 'title=Nota de voz',
               '-metadata', 'artist=Mar\u00eda L\u00f3pez', '-metadata', 'location=+40.4168-003.7038/',
               '-metadata', 'creation_time=2026-05-01T10:20:30Z', '-movflags', '+faststart', out)
        write('voice.m4a', open(out, 'rb').read())


# ---------- Office documents as Word, Excel and PowerPoint write them ----------
# Made with python-docx, openpyxl and python-pptx, then given what Office adds when people work on
# a file: comments, tracked changes, the accounts behind them, the template's path, the folder it
# was saved in, a photo that was deleted from the text but left in the file…

OFFICE_DATE = (2026, 5, 1, 10, 20, 30)
W = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'


def office_package(data, steps):
    """Applies (part, function) steps to an Office file, and writes it again with fixed dates."""
    import zipfile
    src = zipfile.ZipFile(io.BytesIO(data))
    parts = {i.filename: src.read(i.filename) for i in src.infolist()}
    for name, fn in steps:
        old = parts.get(name)
        new = fn(old.decode() if old is not None else None)
        parts[name] = new.encode() if isinstance(new, str) else new
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, value in parts.items():
            info = zipfile.ZipInfo(name, date_time=OFFICE_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, value)
    return buf.getvalue()


def with_rel(rid, type_, target, external=False):
    mode = ' TargetMode="External"' if external else ''
    empty = XML + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
    return lambda x: (x or empty).replace('</Relationships>', f'<Relationship Id="{rid}" Type="{type_}" Target="{target}"{mode}/></Relationships>')


def with_override(part, ct):
    return lambda x: x.replace('</Types>', f'<Override PartName="{part}" ContentType="{ct}"/></Types>')


def with_default(ext, ct):
    def fn(x):
        if f'Extension="{ext}"' in x:
            return x
        i = x.index('>', x.index('<Types')) + 1
        return x[:i] + f'<Default Extension="{ext}" ContentType="{ct}"/>' + x[i:]
    return fn


def replace(old, new, count=1):
    def fn(x):
        assert old in x, old
        return x.replace(old, new, count)
    return fn


def regex(pattern, new):
    import re
    def fn(x):
        y, n = re.subn(pattern, new, x)
        assert n, pattern
        return y
    return fn


def make_office_xlsx(path=None):
    import datetime
    import openpyxl
    from openpyxl.comments import Comment
    from openpyxl.drawing.image import Image as XlImage
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'Gastos'
    ws.append(['Concepto', 'Importe'])
    ws.append(['Tarta', 25])
    ws.append(['Globos', 8])
    ws['A4'] = 'Total'
    ws['B4'] = '=SUM(B2:B3)'
    # Excel starts a comment with its author's name, in bold.
    ws['B2'].comment = Comment('María López:\nRevisar el precio', 'María López')
    ws.add_image(XlImage(os.path.join(OUT, 'camera.jpg')), 'D2')
    notes = wb.create_sheet('Notas')
    notes['A1'] = 'Copia en C:\\Users\\maria\\Documents\\gastos.xlsx'
    p = wb.properties
    p.creator = 'María López'
    p.lastModifiedBy = 'Juan Pérez'
    p.title = 'Gastos de la fiesta'
    p.created = datetime.datetime(2026, 5, 1, 8, 20, 30)
    p.modified = datetime.datetime(2026, 5, 2, 7, 0, 0)
    buf = io.BytesIO()
    wb.save(buf)
    person = '{5F1C2D3E-AAAA-BBBB-CCCC-1234567890AB}'
    steps = [
        ('xl/workbook.xml', regex(r'(<workbookPr\b[^>]*/>)', '<fileSharing userName="María López"/>\\1'
                                  '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
                                  '<mc:Choice xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main" Requires="x15">'
                                  '<x15ac:absPath xmlns:x15ac="http://schemas.microsoft.com/office/spreadsheetml/2010/11/ac" '
                                  'url="C:\\\\Users\\\\maria\\\\Documents\\\\Fiesta\\\\"/></mc:Choice></mc:AlternateContent>')),
        ('xl/persons/person.xml', lambda _: XML + '<personList xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments" '
                                  'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                                  f'<person displayName="María López" id="{person}" userId="maria.lopez@empresa.invalid" providerId="AD"/></personList>'),
        ('xl/_rels/workbook.xml.rels', with_rel('rIdP1', 'http://schemas.microsoft.com/office/2017/10/relationships/person', 'persons/person.xml')),
        ('xl/threadedComments/threadedComment1.xml', lambda _: XML + '<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments" '
                                  'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                                  f'<threadedComment ref="A3" dT="2026-05-01T10:35:12.40" personId="{person}" id="{{0A1B2C3D-0000-1111-2222-333344445555}}">'
                                  '<text>¿Globos de colores?</text></threadedComment></ThreadedComments>'),
        ('xl/worksheets/_rels/sheet1.xml.rels', with_rel('rIdT1', 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment', '../threadedComments/threadedComment1.xml')),
        ('docProps/custom.xml', lambda _: XML + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" '
                                'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
                                '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="MSIP_Label_0f1e2d3c_Enabled"><vt:lpwstr>true</vt:lpwstr></property>'
                                '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="MSIP_Label_0f1e2d3c_Owner"><vt:lpwstr>maria.lopez@empresa.invalid</vt:lpwstr></property>'
                                '</Properties>'),
        ('_rels/.rels', with_rel('rIdC1', W + 'custom-properties', 'docProps/custom.xml')),
        ('[Content_Types].xml', with_override('/xl/persons/person.xml', 'application/vnd.ms-excel.person+xml')),
        ('[Content_Types].xml', with_override('/xl/threadedComments/threadedComment1.xml', 'application/vnd.ms-excel.threadedcomments+xml')),
        ('[Content_Types].xml', with_override('/docProps/custom.xml', 'application/vnd.openxmlformats-officedocument.custom-properties+xml')),
    ]
    data = office_package(buf.getvalue(), steps)
    if path:
        return data
    write_other('accounts.xlsx', data)


def make_office_docx():
    import datetime
    import docx
    from docx.shared import Inches
    d = docx.Document()
    cp = d.core_properties
    cp.author = 'María López'
    cp.last_modified_by = 'Juan Pérez'
    cp.title = 'Carta para Lucía'
    cp.subject = 'Cumpleaños'
    cp.keywords = 'familia, fiesta'
    cp.comments = 'Borrador'
    cp.category = 'Personal'
    cp.revision = 7
    cp.created = datetime.datetime(2026, 5, 1, 8, 20, 30)
    cp.modified = datetime.datetime(2026, 5, 2, 7, 0, 0)
    cp.last_printed = datetime.datetime(2026, 5, 2, 9, 0, 0)
    d.add_heading('Cumpleaños de Lucía', 1)
    p = d.add_paragraph('La fiesta es el sábado a las cinco. ')
    run = p.add_run('Trae la tarta.')
    d.add_comment([run], text='¿Seguro que el sábado?', author='María López', initials='ML')
    d.add_picture(os.path.join(OUT, 'camera.jpg'), width=Inches(3))
    d.add_paragraph('Gracias por venir.')
    buf = io.BytesIO()
    d.save(buf)
    camera = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    w16du = 'http://schemas.microsoft.com/office/word/2023/wordml/word16du'
    steps = [
        # A change tracked by Juan, and one he deleted.
        ('word/document.xml', replace('<w:r><w:t>Trae la tarta.</w:t></w:r>',
                                      '<w:ins w:id="90" w:author="Juan Pérez" w:date="2026-05-02T09:00:00Z" w16du:dateUtc="2026-05-02T09:00:00Z">'
                                      '<w:r><w:t>Trae la tarta.</w:t></w:r></w:ins>'
                                      '<w:del w:id="91" w:author="Juan Pérez" w:date="2026-05-02T09:05:00Z"><w:r><w:delText> Viene el payaso.</w:delText></w:r></w:del>')),
        ('word/document.xml', replace('<w:document ', f'<w:document xmlns:w16du="{w16du}" ')),
        ('word/document.xml', regex(r'mc:Ignorable="([^"]*)"', 'mc:Ignorable="\\1 w16du"')),
        ('word/comments.xml', regex(r'w:date="[^"]*"', 'w:date="2026-05-01T10:30:00Z"')),
        ('word/people.xml', lambda _: XML + '<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">'
                            '<w15:person w15:author="María López"><w15:presenceInfo w15:providerId="AD" '
                            'w15:userId="S::maria.lopez@empresa.invalid::5f1c2d3e-aaaa-bbbb-cccc-1234567890ab"/></w15:person>'
                            '<w15:person w15:author="Juan Pérez"><w15:presenceInfo w15:providerId="None" w15:userId="Juan Pérez"/></w15:person>'
                            '</w15:people>'),
        ('word/commentsExtensible.xml', lambda _: XML + '<w16cex:commentsExtensible xmlns:w16cex="http://schemas.microsoft.com/office/word/2018/wordml/cex">'
                                        '<w16cex:commentExtensible w16cex:durableId="6A1B2C3D" w16cex:dateUtc="2026-05-01T08:30:00Z"/></w16cex:commentsExtensible>'),
        ('word/_rels/document.xml.rels', with_rel('rIdPeople', 'http://schemas.microsoft.com/office/2011/relationships/people', 'people.xml')),
        ('word/_rels/document.xml.rels', with_rel('rIdCex', 'http://schemas.microsoft.com/office/2018/08/relationships/commentsExtensible', 'commentsExtensible.xml')),
        # The workbook of a chart, and a photo taken out of the text but left in the file.
        ('word/embeddings/Hoja_de_calculo.xlsx', lambda _: make_office_xlsx(path=True)),
        ('word/_rels/document.xml.rels', with_rel('rIdPkg', W + 'package', 'embeddings/Hoja_de_calculo.xlsx')),
        ('word/media/borrada.jpeg', lambda _: camera),
        # The template, in the author's own folder.
        ('word/settings.xml', replace('<w:defaultTabStop', '<w:attachedTemplate r:id="rIdTpl"/><w:defaultTabStop')),
        ('word/_rels/settings.xml.rels', with_rel('rIdTpl', W + 'attachedTemplate', 'file:///C:\\Users\\maria\\AppData\\Roaming\\Microsoft\\Templates\\Carta.dotm', external=True)),
        ('docProps/app.xml', replace('<Company/>', '<Company>Fotos María SL</Company>')),
        ('docProps/app.xml', replace('<Manager/>', '<Manager>Ana Ruiz</Manager>')),
        ('docProps/app.xml', replace('<TotalTime>0</TotalTime>', '<TotalTime>42</TotalTime>')),
        ('docProps/custom.xml', lambda _: XML + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" '
                                'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
                                '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Cliente"><vt:lpwstr>Lucía Gómez</vt:lpwstr></property></Properties>'),
        ('_rels/.rels', with_rel('rIdCustom', W + 'custom-properties', 'docProps/custom.xml')),
        ('[Content_Types].xml', with_override('/word/people.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml')),
        ('[Content_Types].xml', with_override('/word/commentsExtensible.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtensible+xml')),
        ('[Content_Types].xml', with_override('/docProps/custom.xml', 'application/vnd.openxmlformats-officedocument.custom-properties+xml')),
        ('[Content_Types].xml', with_default('xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')),
    ]
    write_other('letter.docx', office_package(buf.getvalue(), steps))


def make_office_pptx():
    import datetime
    from pptx import Presentation
    from pptx.util import Inches
    prs = Presentation()
    s = prs.slides.add_slide(prs.slide_layouts[1])
    s.shapes.title.text = 'Fiesta de Lucía'
    s.placeholders[1].text = 'Sábado a las cinco'
    s.shapes.add_picture(os.path.join(OUT, 'camera.jpg'), Inches(5.5), Inches(3.5), width=Inches(3))
    cp = prs.core_properties
    cp.author = 'María López'
    cp.last_modified_by = 'Juan Pérez'
    cp.title = 'Fiesta'
    cp.revision = 3
    cp.created = datetime.datetime(2026, 5, 1, 8, 20, 30)
    cp.modified = datetime.datetime(2026, 5, 2, 7, 0, 0)
    buf = io.BytesIO()
    prs.save(buf)
    author = '{2B3C4D5E-1111-2222-3333-444455556666}'
    p188 = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main'
    steps = [
        ('ppt/commentAuthors.xml', lambda _: XML + '<p:cmAuthorLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                                   'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
                                   'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                                   '<p:cmAuthor id="1" name="María López" initials="ML" lastIdx="1" clrIdx="0"><p:extLst>'
                                   '<p:ext uri="{19B8F6BF-5375-455C-9EA6-DF929625EA0E}"><p15:presenceInfo xmlns:p15="http://schemas.microsoft.com/office/powerpoint/2012/main" '
                                   'userId="maria.lopez@empresa.invalid" providerId="AD"/></p:ext></p:extLst></p:cmAuthor></p:cmAuthorLst>'),
        ('ppt/comments/comment1.xml', lambda _: XML + '<p:cmLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                                      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
                                      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                                      '<p:cm authorId="1" dt="2026-05-01T10:40:00.000" idx="1"><p:pos x="10" y="10"/><p:text>Cambiar la foto</p:text></p:cm></p:cmLst>'),
        ('ppt/authors.xml', lambda _: XML + f'<p188:authorLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                            f'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p188="{p188}">'
                            f'<p188:author id="{author}" name="Juan Pérez" initials="JP" userId="S::juan.perez@empresa.invalid::77aa" providerId="AD"/></p188:authorLst>'),
        ('ppt/comments/modernComment_100_1.xml', lambda _: XML + f'<p188:cmLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                                                 f'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p188="{p188}">'
                                                 f'<p188:cm id="{{3C4D5E6F-1111-2222-3333-444455556666}}" authorId="{author}" created="2026-05-02T08:15:00.000">'
                                                 '<p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="es-ES"/><a:t>Mejor a las seis</a:t></a:r></a:p></p188:txBody>'
                                                 '</p188:cm></p188:cmLst>'),
        ('ppt/_rels/presentation.xml.rels', with_rel('rIdCA', W + 'commentAuthors', 'commentAuthors.xml')),
        ('ppt/_rels/presentation.xml.rels', with_rel('rIdAu', 'http://schemas.microsoft.com/office/2018/10/relationships/authors', 'authors.xml')),
        ('ppt/slides/_rels/slide1.xml.rels', with_rel('rIdCm', W + 'comments', '../comments/comment1.xml')),
        ('ppt/slides/_rels/slide1.xml.rels', with_rel('rIdMc', 'http://schemas.microsoft.com/office/2018/10/relationships/comments', '../comments/modernComment_100_1.xml')),
        ('[Content_Types].xml', with_override('/ppt/commentAuthors.xml', 'application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml')),
        ('[Content_Types].xml', with_override('/ppt/comments/comment1.xml', 'application/vnd.openxmlformats-officedocument.presentationml.comments+xml')),
        ('[Content_Types].xml', with_override('/ppt/authors.xml', 'application/vnd.ms-powerpoint.authors+xml')),
        ('[Content_Types].xml', with_override('/ppt/comments/modernComment_100_1.xml', 'application/vnd.ms-powerpoint.comments+xml')),
    ]
    write_other('slides.pptx', office_package(buf.getvalue(), steps))


def make_office_documents():
    make_office_docx()
    make_office_xlsx()
    make_office_pptx()


# ---------- PDF files that Lookr cleans ----------

PDF_XMP = xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
    xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <dc:creator><rdf:Seq><rdf:li>Mar\u00eda L\u00f3pez</rdf:li></rdf:Seq></dc:creator>
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Informe de gastos</rdf:li></rdf:Alt></dc:title>
   <xmp:CreatorTool>Microsoft\u00ae Word para Microsoft 365</xmp:CreatorTool>
   <xmp:CreateDate>2026-05-01T10:20:30+02:00</xmp:CreateDate>
   <xmpMM:DocumentID>uuid:6c1e4a52-8a3b-4f7e-9d21-0b5c3e7f9a10</xmpMM:DocumentID>
   <pdf:Producer>Microsoft\u00ae Word para Microsoft 365</pdf:Producer>
  </rdf:Description>''')


def png_up_rows(rows):
    """Rows with the PNG `Up` predictor, as cross-reference streams use it."""
    out = b''
    prev = bytes(len(rows[0]))
    for r in rows:
        out += b'\x02' + bytes((a - b) & 255 for a, b in zip(r, prev))
        prev = r
    return out


def make_report_pdf():
    """A report made with reportlab and edited with pypdf: comments, a link to a file of the computer,
    an attachment, XMP, a page thumbnail, Illustrator's private data, and a second save appended
    to the first one (with a comment that was deleted, but is still in the file)."""
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas
    from pypdf import PdfReader, PdfWriter
    from pypdf.annotations import FreeText, Text
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, FloatObject, NameObject, NumberObject, TextStringObject

    photo = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4, invariant=1)
    c.setTitle('Informe de gastos')
    c.setAuthor('Mar\u00eda L\u00f3pez')
    c.setSubject('Gastos de mayo')
    c.setKeywords('gastos, mayo, equipo')
    c.setCreator('Microsoft\u00ae Word para Microsoft 365')
    c.setFont('Helvetica-Bold', 18)
    c.drawString(72, 770, 'Informe de gastos de mayo')
    c.setFont('Helvetica', 11)
    c.drawString(72, 745, 'Resumen de los gastos del equipo durante el mes de mayo.')
    c.setFont('Helvetica', 8)
    c.drawString(72, 728, 'Clave para el script de exportacion: ' + FAKE_OPENAI_KEY)
    c.drawImage(ImageReader(io.BytesIO(photo)), 72, 480, width=240, height=180)
    c.setFont('Helvetica', 11)
    c.drawString(72, 455, 'Foto de la cena del equipo.')
    c.drawString(72, 420, 'Anexo con las facturas')
    c.showPage()
    c.setFont('Helvetica', 11)
    for i, line in enumerate(['Transporte: 120,50 EUR', 'Comidas: 86,20 EUR', 'Material: 42,00 EUR', 'Total: 248,70 EUR']):
        c.drawString(72, 770 - 18 * i, line)
    c.showPage()
    c.save()

    w = PdfWriter(clone_from=PdfReader(io.BytesIO(buf.getvalue())))
    w.add_metadata({
        '/Producer': 'Microsoft\u00ae Word para Microsoft 365',
        '/CreationDate': "D:20260501102030+02'00'",
        '/ModDate': "D:20260501110000+02'00'",
        '/Company': 'Fotos Mar\u00eda SL',
    })
    note = w.add_annotation(0, Text(rect=(420, 700, 440, 720), text='Revisa estos importes antes del lunes', open=False))
    note[NameObject('/T')] = TextStringObject('Juan P\u00e9rez')
    note[NameObject('/M')] = TextStringObject('D:20260502090000Z')
    note[NameObject('/CreationDate')] = TextStringObject('D:20260502085500Z')
    done = w.add_annotation(0, FreeText(text='Comprobado', rect=(420, 640, 540, 660)))
    done[NameObject('/T')] = TextStringObject('Ana Ruiz')
    done[NameObject('/M')] = TextStringObject('D:20260502100000Z')
    w.add_annotation(0, DictionaryObject({
        NameObject('/Type'): NameObject('/Annot'),
        NameObject('/Subtype'): NameObject('/Link'),
        NameObject('/Rect'): ArrayObject([FloatObject(72), FloatObject(415), FloatObject(240), FloatObject(432)]),
        NameObject('/Border'): ArrayObject([NumberObject(0), NumberObject(0), NumberObject(0)]),
        NameObject('/A'): DictionaryObject({
            NameObject('/S'): NameObject('/GoToR'),
            NameObject('/F'): TextStringObject('C:\\Users\\maria\\Documents\\facturas-mayo.pdf'),
            NameObject('/D'): ArrayObject([NumberObject(0), NameObject('/Fit')]),
        }),
    }))
    w.add_attachment('notas.txt', 'Pendiente: la factura del taxi.\n'.encode())
    for spec in w._root_object['/Names']['/EmbeddedFiles']['/Names'][1::2]:
        ef = spec.get_object()['/EF']['/F'].get_object()
        ef[NameObject('/Params')] = DictionaryObject({
            NameObject('/CreationDate'): TextStringObject('D:20260430183000+02\'00\''),
            NameObject('/ModDate'): TextStringObject('D:20260430184500+02\'00\''),
            NameObject('/Size'): NumberObject(32),
        })
    meta = DecodedStreamObject()
    meta.set_data(PDF_XMP)
    meta.update({NameObject('/Type'): NameObject('/Metadata'), NameObject('/Subtype'): NameObject('/XML')})
    w._root_object[NameObject('/Metadata')] = w._add_object(meta)
    page = w.pages[0]
    # A thumbnail of the page, drawn before the photo was put in.
    tw, th = 24, 34
    thumb = DecodedStreamObject()
    thumb.set_data(bytes([200, 210, 220]) * (tw * th))
    thumb.update({NameObject('/Width'): NumberObject(tw), NameObject('/Height'): NumberObject(th), NameObject('/ColorSpace'): NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'): NumberObject(8)})
    page[NameObject('/Thumb')] = w._add_object(thumb.flate_encode())
    # What Illustrator keeps to open the file as its own: here, a few bytes with a path in them.
    private = DecodedStreamObject()
    private.set_data(b'%AI12_CompressedData C:\\Users\\maria\\Desktop\\logo-final.ai')
    page[NameObject('/PieceInfo')] = DictionaryObject({NameObject('/Illustrator'): DictionaryObject({
        NameObject('/LastModified'): TextStringObject("D:20260429170000+02'00'"),
        NameObject('/Private'): DictionaryObject({NameObject('/AIPrivateData1'): w._add_object(private)}),
    })})
    page[NameObject('/LastModified')] = TextStringObject("D:20260429170000+02'00'")
    first = io.BytesIO()
    w.write(first)

    # A second save, appended: a new title, and Ana's comment deleted (it stays in the first save).
    w2 = PdfWriter(io.BytesIO(first.getvalue()), incremental=True)
    w2.add_metadata({'/Title': 'Informe de gastos (final)', '/ModDate': "D:20260503120000+02'00'"})
    page = w2.pages[0]
    page[NameObject('/Annots')] = ArrayObject([a for a in page['/Annots'] if a.get_object().get('/T') != 'Ana Ruiz'])
    out = io.BytesIO()
    w2.write(out)
    write_other('report.pdf', out.getvalue())


def make_libreoffice_pdf():
    """letter.docx exported by LibreOffice as PDF/A-2b, with its comments."""
    src = os.path.join(OTHER, 'letter.docx')
    opts = json.dumps({'SelectPdfVersion': {'type': 'long', 'value': '2'}, 'ExportNotes': {'type': 'boolean', 'value': 'true'}})
    with tempfile.TemporaryDirectory() as tmp:
        profile = 'file://' + os.path.join(tmp, 'profile')
        subprocess.run(['soffice', f'-env:UserInstallation={profile}', '--headless', '--convert-to', f'pdf:writer_pdf_Export:{opts}', '--outdir', tmp, src],
                       check=True, capture_output=True, timeout=300)
        data = open(os.path.join(tmp, 'letter.pdf'), 'rb').read()
    write_other('letter-pdfa.pdf', data)


def make_compressed_pdf():
    """A PDF 1.5 as newer programs save it: objects packed in compressed object streams, a
    cross-reference stream with the PNG predictor, a first page ready for the web (linearized),
    and a second save appended to the first one."""
    import zlib
    jpeg = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    w, h = Image.open(io.BytesIO(jpeg)).size
    content = (b'BT /F1 16 Tf 72 760 Td (Contrato de alquiler) Tj ET\n'
               b'BT /F1 9 Tf 72 740 Td [(Token de acceso: ) -300 (' + FAKE_HF_TOKEN.encode() + b')] TJ ET\n'
               b'q 192 0 0 144 72 560 cm /Im1 Do Q\n')
    packed = {
        3: b'<< /Type /Catalog /Pages 4 0 R /Lang (es-ES) >>',
        4: b'<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
        5: b'<< /Type /Page /Parent 4 0 R /MediaBox [0 0 595 842] /Contents 8 0 R '
           b'/Resources << /Font << /F1 7 0 R >> /XObject << /Im1 9 0 R >> >> /Annots [6 0 R 12 0 R] >>',
        6: b'<< /Type /Annot /Subtype /Text /Rect [500 760 520 780] /T ' + pdf_hex('Juan P\u00e9rez') +
           b' /Contents (Falta la firma del inquilino) /M (D:20260502090000Z) /Name /Comment >>',
        7: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        11: b'<< /Author ' + pdf_hex('Luc\u00eda G\u00f3mez') + b' /Producer (Old Producer 1.0) /CreationDate (D:20250101090000Z) >>',
        12: b'<< /Type /Annot /Subtype /FileAttachment /Rect [500 700 520 720] /FS 13 0 R /T (Juan P\\351rez) /Contents (Plano) /M (D:20260502091000Z) >>',
        13: b'<< /Type /Filespec /F (/C/Users/maria/Desktop/plano-piso.dwg) /UF ' + pdf_hex('C:\\Users\\mar\u00eda\\Desktop\\plano-piso.dwg') +
            b' /EF << /F 14 0 R >> >>',
    }

    def objstm(objs):
        head, body = b'', b''
        for n in sorted(objs):
            head += b'%d %d ' % (n, len(body))
            body += objs[n] + b'\n'
        data = zlib.compress(head + body)
        return b'<< /Type /ObjStm /N %d /First %d /Filter /FlateDecode /Length %d >>\nstream\n' % (len(objs), len(head), len(data)) + data + b'\nendstream', sorted(objs)

    zcontent = zlib.compress(content)
    hint = zlib.compress(bytes(64))
    attachment = b'DWG fake'
    plain = {
        2: b'<< /Length %d /Filter /FlateDecode /S 32 >>\nstream\n' % len(hint) + hint + b'\nendstream',
        8: b'<< /Length %d /Filter /FlateDecode >>\nstream\n' % len(zcontent) + zcontent + b'\nendstream',
        9: b'<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length 10 0 R >>\nstream\n' % (w, h) + jpeg + b'\nendstream',
        10: b'%d' % len(jpeg),
        14: b'<< /Type /EmbeddedFile /Length %d /Params << /Size %d /CreationDate (D:20260428120000+02\'00\') /ModDate (D:20260428121500+02\'00\') >> >>\nstream\n' % (len(attachment), len(attachment)) + attachment + b'\nendstream',
    }
    stm, members = objstm(packed)
    plain[15] = stm

    def xref_stream(entries, size, extra, at, index):
        rows = [bytes([t]) + f2.to_bytes(3, 'big') + bytes([f3]) for t, f2, f3 in entries]
        data = zlib.compress(png_up_rows(rows))
        return (b'<< /Type /XRef /Size %d /W [1 3 1] /Index [%s] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 5 >> /Length %d %s >>\nstream\n'
                % (size, b' '.join(b'%d' % x for x in index), len(data), extra) + data + b'\nendstream')

    # First save, linearized: the linearization dictionary is the first object.
    lin_placeholder = b'<< /Linearized 1 /L 0000000000 /H [ 0000000000 0000000000 ] /O 5 /E 0000000000 /N 1 /T 0000000000 >>'
    out = b'%PDF-1.5\n%\xe2\xe3\xcf\xd3\n'
    offsets = {}
    offsets[1] = len(out)
    out += b'1 0 obj\n' + lin_placeholder + b'\nendobj\n'
    for n in (2, 8, 9, 10, 14, 15):
        offsets[n] = len(out)
        out += b'%d 0 obj\n' % n + plain[n] + b'\nendobj\n'
    xref1 = len(out)
    offsets[16] = xref1
    entries = []
    for n in range(17):
        if n == 0:
            entries.append((0, 0, 255))
        elif n in offsets:
            entries.append((1, offsets[n], 0))
        elif n in members:
            entries.append((2, 15, members.index(n)))
        else:
            entries.append((0, 0, 0))
    ident = b'<6C6F6F6B722D70646631352D746573743A>'[:34] + b'>'
    trailer1 = b'/Root 3 0 R /Info 11 0 R /ID [<0F1E2D3C4B5A69788796A5B4C3D2E1F0><0F1E2D3C4B5A69788796A5B4C3D2E1F0>]'
    out += b'16 0 obj\n' + xref_stream(entries, 17, trailer1, xref1, [0, 17]) + b'\nendobj\nstartxref\n%d\n%%%%EOF\n' % xref1
    first_len = len(out)
    lin = b'<< /Linearized 1 /L %010d /H [ %010d %010d ] /O 5 /E %010d /N 1 /T %010d >>' % (first_len, offsets[2], len(plain[2]), offsets[15], xref1)
    assert len(lin) == len(lin_placeholder)
    out = out.replace(lin_placeholder, lin, 1)

    # Second save: new document information, in a new object stream.
    info = {11: b'<< /Title (Contrato de alquiler) /Author ' + pdf_hex('Mar\u00eda L\u00f3pez') +
                b' /Creator (Writer) /Producer (Adobe PDF Library 17.0) /CreationDate (D:20260501102030+02\'00\') /ModDate (D:20260502093000+02\'00\') >>'}
    stm2, _ = objstm(info)
    at17 = len(out)
    out += b'17 0 obj\n' + stm2 + b'\nendobj\n'
    xref2 = len(out)
    entries2 = [(2, 17, 0), (1, at17, 0), (1, xref2, 0)]
    trailer2 = trailer1 + b' /Prev %d' % xref1
    out += b'18 0 obj\n' + xref_stream(entries2, 19, trailer2, xref2, [11, 1, 17, 2]) + b'\nendobj\nstartxref\n%d\n%%%%EOF\n' % xref2
    write_other('compressed.pdf', out)


def make_protected_pdfs():
    """Two PDFs Lookr only inspects: one encrypted (with an owner password), one signed."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    from pypdf import PdfReader, PdfWriter
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4, invariant=1)
    c.setAuthor('Mar\u00eda L\u00f3pez')
    c.setTitle('Nomina de mayo')
    c.drawString(72, 770, 'Nomina de mayo')
    c.showPage()
    c.save()
    w = PdfWriter(clone_from=PdfReader(io.BytesIO(buf.getvalue())))
    w.encrypt(user_password='', owner_password='lookr-owner-only', algorithm='AES-128')
    out = io.BytesIO()
    w.write(out)
    write_other('protected.pdf', out.getvalue())

    content = b'BT /F1 14 Tf 72 760 Td (Contrato firmado) Tj ET'
    objs = {
        1: b'<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /SigFlags 3 >> >>',
        2: b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> /Annots [5 0 R] >>',
        4: b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream',
        5: b'<< /Type /Annot /Subtype /Widget /FT /Sig /T (Firma1) /Rect [0 0 0 0] /F 132 /P 3 0 R /V 6 0 R >>',
        6: b'<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /Name ' + pdf_literal('Mar\u00eda L\u00f3pez') +
           b' /M (D:20260502100000+02\'00\') /ByteRange [0 0 0 0] /Contents <' + b'00' * 64 + b'> >>',
        7: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        8: b'<< /Author ' + pdf_literal('Mar\u00eda L\u00f3pez') + b' /Producer (Firmador 2.0) >>',
    }
    out = b'%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'
    offsets = {}
    for n in sorted(objs):
        offsets[n] = len(out)
        out += b'%d 0 obj\n' % n + objs[n] + b'\nendobj\n'
    xref = len(out)
    out += b'xref\n0 9\n0000000000 65535 f \n' + b''.join(b'%010d 00000 n \n' % offsets[n] for n in range(1, 9))
    out += b'trailer\n<< /Size 9 /Root 1 0 R /Info 8 0 R >>\nstartxref\n%d\n%%%%EOF\n' % xref
    write_other('signed.pdf', out)


C2PA_NAME = 'Content Credentials'


def hand_pdf(objects, root, info=None, packed=(), version=b'1.4'):
    """A PDF written by hand: `objects` maps numbers to the bytes between `obj` and `endobj`.
    Numbers in `packed` go into one compressed object stream, with a cross-reference stream;
    without them, the cross-reference table is the classic one."""
    import zlib
    out = b'%PDF-' + version + b'\n%\xe2\xe3\xcf\xd3\n'
    offsets = {}
    plain = [n for n in sorted(objects) if n not in packed]
    for n in plain:
        offsets[n] = len(out)
        out += b'%d 0 obj\n' % n + objects[n] + b'\nendobj\n'
    trailer = b'/Root %d 0 R' % root + (b' /Info %d 0 R' % info if info else b'')
    size = max(objects) + 1
    if not packed:
        xref = len(out)
        out += b'xref\n0 %d\n0000000000 65535 f \n' % size
        for n in range(1, size):
            out += b'%010d 00000 n \n' % offsets[n] if n in offsets else b'0000000000 00000 f \n'
        return out + b'trailer\n<< /Size %d %s >>\nstartxref\n%d\n%%%%EOF\n' % (size, trailer, xref)
    stm, xrefnum = size, size + 1
    members = sorted(packed)
    head, body = b'', b''
    for n in members:
        head += b'%d %d ' % (n, len(body))
        body += objects[n] + b'\n'
    data = zlib.compress(head + body)
    offsets[stm] = len(out)
    out += b'%d 0 obj\n<< /Type /ObjStm /N %d /First %d /Filter /FlateDecode /Length %d >>\nstream\n' % (stm, len(members), len(head), len(data)) + data + b'\nendstream\nendobj\n'
    xref = len(out)
    offsets[xrefnum] = xref
    rows = b''
    for n in range(xrefnum + 1):
        if n in offsets:
            rows += bytes([1]) + offsets[n].to_bytes(3, 'big') + bytes([0])
        elif n in members:
            rows += bytes([2]) + stm.to_bytes(3, 'big') + bytes([members.index(n)])
        else:
            rows += bytes([0, 0, 0, 0, 255 if n == 0 else 0])
    table = zlib.compress(rows)
    out += (b'%d 0 obj\n<< /Type /XRef /Size %d /W [1 3 1] /Filter /FlateDecode /Length %d %s >>\nstream\n' % (xrefnum, xrefnum + 1, len(table), trailer)
            + table + b'\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n' % xref)
    return out


def text_page(lines):
    """The content of a page with lines of Helvetica (font /F1), from the top."""
    out = b''
    for i, (size, text) in enumerate(lines):
        out += b'BT /F1 %d Tf 72 %d Td (%s) Tj ET\n' % (size, 770 - 24 * i, text.encode('latin-1'))
    return out


def flate_stream(data, extra=b''):
    import zlib
    z = zlib.compress(data)
    return b'<< /Length %d /Filter /FlateDecode%s >>\nstream\n' % (len(z), extra) + z + b'\nendstream'


def make_c2pa_pdf():
    """A leaflet written with an AI assistant, with Content Credentials attached the way the C2PA
    SDK (c2pa-rs) attaches them: an embedded file whose file specification says /AFRelationship
    /C2PA_Manifest and /Subtype /application#2Fc2pa, listed in the catalog's /AF and in the
    EmbeddedFiles name tree as "Content Credentials". It also has XMP, an attachment of its own
    and the usual document information. The manifest names who signed it (an identity assertion)."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, NameObject, TextStringObject

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4, invariant=1)
    c.setTitle('Folleto de la exposici\u00f3n')
    c.setAuthor('Mar\u00eda L\u00f3pez')
    c.setCreator('Lookr Test Writer')
    c.setFont('Helvetica-Bold', 20)
    c.drawString(72, 770, 'Exposici\u00f3n de primavera')
    c.setFont('Helvetica', 11)
    c.drawString(72, 745, 'Del 3 al 28 de mayo, en la sala 2 del centro cultural.')
    c.showPage()
    c.save()

    w = PdfWriter(clone_from=PdfReader(io.BytesIO(buf.getvalue())))
    w.add_metadata({'/Producer': 'Lookr Test Writer 2.4', '/CreationDate': "D:20260510093000+02'00'", '/ModDate': "D:20260510094500+02'00'"})
    meta = DecodedStreamObject()
    meta.set_data(xmp_packet('''  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <dc:creator><rdf:Seq><rdf:li>Mar\u00eda L\u00f3pez</rdf:li></rdf:Seq></dc:creator>
   <xmp:CreatorTool>Lookr Test Writer 2.4</xmp:CreatorTool>
   <xmp:CreateDate>2026-05-10T09:30:00+02:00</xmp:CreateDate>
   <pdf:Producer>Lookr Test Writer 2.4</pdf:Producer>
  </rdf:Description>'''))
    meta.update({NameObject('/Type'): NameObject('/Metadata'), NameObject('/Subtype'): NameObject('/XML')})
    w._root_object[NameObject('/Metadata')] = w._add_object(meta)
    w.add_attachment('notas.txt', 'Imprimir 200 copias.\n'.encode())

    m = manifest('Lookr Test Docs Inc.', 'Lookr Test Writer', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.created', 'digitalSourceType': IPTC + 'trainedAlgorithmicMedia', 'softwareAgent': {'name': 'Lookr Test Assistant'}},
        ]}),
        cbor_assertion('cawg.identity', {'signer_payload': {'sig_type': 'cawg.x509.cose'}, 'signature': b'\x00' * 16}),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ], title='folleto-exposicion.pdf')
    data = DecodedStreamObject()
    data.set_data(store([m]))
    spec_ref = w._add_object(DictionaryObject({
        NameObject('/Type'): NameObject('/Filespec'),
        NameObject('/AFRelationship'): NameObject('/C2PA_Manifest'),
        NameObject('/Subtype'): NameObject('/application/c2pa'),
        NameObject('/Desc'): TextStringObject(C2PA_NAME),
        NameObject('/F'): TextStringObject(C2PA_NAME),
        NameObject('/UF'): TextStringObject(C2PA_NAME),
        NameObject('/EF'): DictionaryObject({NameObject('/F'): w._add_object(data.flate_encode())}),
    }))
    w._root_object[NameObject('/AF')] = ArrayObject([spec_ref])
    tree = w._root_object['/Names']['/EmbeddedFiles']
    # Names in the tree are sorted: "Content Credentials" comes before "notas.txt".
    tree[NameObject('/Names')] = ArrayObject([TextStringObject(C2PA_NAME), spec_ref] + list(tree['/Names']))
    out = io.BytesIO()
    w.write(out)
    write_other('c2pa.pdf', out.getvalue())


def make_c2pa_annot_pdf():
    """A contract whose Content Credentials were added by a second save, attached the other way
    the C2PA specification allows (the one it asks for when the file already has a signature): a
    FileAttachment annotation on the first page (hidden, next to a comment) and the catalog's /AF,
    an array of its own. The stream says /Subtype /application#2Fc2pa; the file has no XMP, and
    the manifest no personal data."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    from pypdf import PdfReader, PdfWriter
    from pypdf.annotations import Text
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, FloatObject, NameObject, NumberObject, TextStringObject

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4, invariant=1)
    c.setAuthor('Mar\u00eda L\u00f3pez')
    c.setFont('Helvetica-Bold', 18)
    c.drawString(72, 770, 'Contrato de servicios')
    c.setFont('Helvetica', 11)
    c.drawString(72, 745, 'Entre la empresa y el cliente, para el mantenimiento de la web.')
    c.showPage()
    c.save()
    w = PdfWriter(clone_from=PdfReader(io.BytesIO(buf.getvalue())))
    note = w.add_annotation(0, Text(rect=(500, 760, 520, 780), text='Falta la fecha de inicio', open=False))
    note[NameObject('/T')] = TextStringObject('Juan P\u00e9rez')
    note[NameObject('/M')] = TextStringObject('D:20260512100000Z')
    first = io.BytesIO()
    w.write(first)

    w2 = PdfWriter(io.BytesIO(first.getvalue()), incremental=True)
    w2.add_metadata({'/Producer': 'Lookr Test PDF Editor 5.0', '/ModDate': "D:20260512110000+02'00'"})
    m = manifest('Lookr Test Sign Inc.', 'Lookr Test PDF Editor', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.created', 'digitalSourceType': IPTC + 'digitalCreation', 'softwareAgent': 'Lookr Test PDF Editor 5.0'},
        ]}),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ], title='contrato-servicios.pdf')
    data = DecodedStreamObject()
    data.set_data(store([m]))
    data.update({NameObject('/Type'): NameObject('/EmbeddedFile'), NameObject('/Subtype'): NameObject('/application/c2pa')})
    spec_ref = w2._add_object(DictionaryObject({
        NameObject('/Type'): NameObject('/Filespec'),
        NameObject('/AFRelationship'): NameObject('/C2PA_Manifest'),
        NameObject('/F'): TextStringObject(C2PA_NAME),
        NameObject('/UF'): TextStringObject(C2PA_NAME),
        NameObject('/EF'): DictionaryObject({NameObject('/F'): w2._add_object(data)}),
    }))
    annot_ref = w2._add_object(DictionaryObject({
        NameObject('/Type'): NameObject('/Annot'),
        NameObject('/Subtype'): NameObject('/FileAttachment'),
        NameObject('/Rect'): ArrayObject([FloatObject(0), FloatObject(0), FloatObject(10), FloatObject(10)]),
        NameObject('/F'): NumberObject(2),
        NameObject('/FS'): spec_ref,
        NameObject('/Contents'): TextStringObject(C2PA_NAME),
    }))
    page = w2.pages[0]
    page[NameObject('/Annots')] = ArrayObject(list(page['/Annots']) + [annot_ref])
    w2._root_object[NameObject('/AF')] = w2._add_object(ArrayObject([spec_ref]))
    out = io.BytesIO()
    w2.write(out)
    write_other('c2pa-annot.pdf', out.getvalue())


def make_c2pa_compressed_pdf():
    """Content Credentials in a PDF 1.5 that keeps its objects in a compressed object stream: the
    catalog's /AF and an EmbeddedFiles name tree with an intermediate node (/Kids). The manifest
    says which file it was made from (an ingredient), and that an AI assistant rewrote part of it.
    The file has no XMP."""
    m = manifest('Lookr Test PDF Editor Inc.', 'Lookr Test PDF Editor', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.opened', 'softwareAgent': 'Lookr Test PDF Editor 5.0'},
            {'action': 'c2pa.edited', 'digitalSourceType': IPTC + 'compositeWithTrainedAlgorithmicMedia', 'softwareAgent': {'name': 'Lookr Test Assistant'}},
            {'action': 'c2pa.converted', 'softwareAgent': 'Lookr Test PDF Editor 5.0'},
        ]}),
        cbor_assertion('c2pa.ingredient.v3', {'dc:title': 'presupuesto-borrador.docx', 'dc:format': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'relationship': 'parentOf'}),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ], title='presupuesto.pdf')
    name = pdf_literal(C2PA_NAME)
    objects = {
        1: b'<< /Type /Catalog /Pages 2 0 R /AF [5 0 R] /Names << /EmbeddedFiles 7 0 R >> /Lang (es-ES) >>',
        2: b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 9 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
        4: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        5: b'<< /Type /Filespec /AFRelationship /C2PA_Manifest /Subtype /application#2Fc2pa /F ' + name + b' /UF ' + name + b' /Desc ' + name + b' /EF << /F 10 0 R >> >>',
        6: b'<< /Author ' + pdf_hex('Mar\u00eda L\u00f3pez') + b' /Producer (Lookr Test PDF Editor 5.0) /CreationDate (D:20260514120000+02\'00\') >>',
        7: b'<< /Kids [8 0 R] >>',
        8: b'<< /Limits [' + name + b' ' + name + b'] /Names [' + name + b' 5 0 R] >>',
        9: flate_stream(text_page([(18, 'Presupuesto de la reforma'), (11, 'Cocina y bano: 12.400 EUR, IVA incluido.')])),
        10: flate_stream(store([m])),
    }
    write_other('c2pa-compressed.pdf', hand_pdf(objects, root=1, info=6, packed=(1, 2, 3, 4, 5, 6, 7, 8), version=b'1.5'))


def make_c2pa_only_pdf():
    """A page made by an AI tool, with nothing in it but its Content Credentials (no information,
    no XMP, no identifier): like a picture straight from a generator."""
    m = manifest('Lookr Test AI Inc.', 'Lookr Test Generator', [
        cbor_assertion('c2pa.actions.v2', {'actions': [
            {'action': 'c2pa.created', 'digitalSourceType': IPTC + 'trainedAlgorithmicMedia', 'softwareAgent': {'name': 'Lookr Test Model'}},
        ]}),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ], title='paisaje.pdf')
    name = pdf_literal(C2PA_NAME)
    objects = {
        1: b'<< /Type /Catalog /Pages 2 0 R /AF [5 0 R] /Names << /EmbeddedFiles << /Names [' + name + b' 5 0 R] >> >> >>',
        2: b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 6 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
        4: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        5: b'<< /Type /Filespec /AFRelationship /C2PA_Manifest /Subtype /application#2Fc2pa /F ' + name + b' /UF ' + name + b' /EF << /F 7 0 R >> >>',
        6: flate_stream(text_page([(18, 'Un paisaje de montana al atardecer')])),
        7: flate_stream(store([m])),
    }
    data = hand_pdf(objects, root=1)
    write_other('c2pa-only.pdf', data)
    return data


def make_c2pa_signed_pdf():
    """A signed contract with Content Credentials in a FileAttachment annotation, as the C2PA
    specification asks for files that already have a signature. Lookr only inspects it."""
    m = manifest('Lookr Test Sign Inc.', 'Lookr Test PDF Editor', [
        cbor_assertion('c2pa.actions.v2', {'actions': [{'action': 'c2pa.created', 'digitalSourceType': IPTC + 'digitalCreation'}]}),
        cbor_assertion('c2pa.hash.data', {'alg': 'sha256', 'hash': b'\x00' * 32, 'exclusions': []}),
    ], title='contrato-firmado.pdf')
    name = pdf_literal(C2PA_NAME)
    objects = {
        1: b'<< /Type /Catalog /Pages 2 0 R /AF [9 0 R] /AcroForm << /Fields [5 0 R] /SigFlags 3 >> >>',
        2: b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> /Annots [5 0 R 11 0 R] >>',
        4: flate_stream(text_page([(14, 'Contrato firmado')])),
        5: b'<< /Type /Annot /Subtype /Widget /FT /Sig /T (Firma1) /Rect [0 0 0 0] /F 132 /P 3 0 R /V 6 0 R >>',
        6: b'<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /Name ' + pdf_literal('Mar\u00eda L\u00f3pez') +
           b' /M (D:20260502100000+02\'00\') /ByteRange [0 0 0 0] /Contents <' + b'00' * 64 + b'> >>',
        7: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        8: b'<< /Author ' + pdf_literal('Mar\u00eda L\u00f3pez') + b' /Producer (Firmador 2.0) >>',
        9: b'<< /Type /Filespec /AFRelationship /C2PA_Manifest /Subtype /application#2Fc2pa /F ' + name + b' /UF ' + name + b' /EF << /F 10 0 R >> >>',
        10: flate_stream(store([m])),
        11: b'<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 10 10] /F 2 /FS 9 0 R /Contents ' + name + b' >>',
    }
    write_other('c2pa-signed.pdf', hand_pdf(objects, root=1, info=8, version=b'1.7'))


def append_update(base, objects, root, size):
    """Saves `base` again by appending `objects` (number → bytes), the way an incremental save does."""
    prev = int(base[base.rindex(b'startxref') + 9:].split()[0])
    out = base
    offsets = {}
    for n in sorted(objects):
        offsets[n] = len(out)
        out += b'%d 0 obj\n' % n + objects[n] + b'\nendobj\n'
    xref = len(out)
    out += b'xref\n0 1\n0000000000 65535 f \n'
    for n in sorted(objects):
        out += b'%d 1\n%010d 00000 n \n' % (n, offsets[n])
    return out + b'trailer\n<< /Size %d /Root %d 0 R /Prev %d >>\nstartxref\n%d\n%%%%EOF\n' % (size, root, prev, xref)


def make_c2pa_removed_pdf():
    """The leaflet made by an AI tool, saved again by a program that took its Content Credentials
    out of the catalog, but left them in the file, in the first version."""
    base = make_c2pa_only_pdf()
    write_other('c2pa-removed.pdf', append_update(base, {1: b'<< /Type /Catalog /Pages 2 0 R >>'}, root=1, size=8))


def make_c2pa_pdfs():
    make_c2pa_pdf()
    make_c2pa_annot_pdf()
    make_c2pa_compressed_pdf()
    make_c2pa_signed_pdf()
    # Writes c2pa-only.pdf too.
    make_c2pa_removed_pdf()


def make_pdfs():
    make_report_pdf()
    make_libreoffice_pdf()
    make_compressed_pdf()
    make_protected_pdfs()
    make_c2pa_pdfs()


def soffice_save_as(src, ext, tmp):
    """`src` opened and saved by LibreOffice as `ext` (odt, ods, odp)."""
    profile = 'file://' + os.path.join(tmp, 'profile')
    subprocess.run(['soffice', f'-env:UserInstallation={profile}', '--headless', '--convert-to', ext, '--outdir', tmp, src],
                   check=True, capture_output=True, timeout=300)
    return open(os.path.join(tmp, os.path.splitext(os.path.basename(src))[0] + '.' + ext), 'rb').read()


def edit_package(data, edit):
    """An OpenDocument package written again with `edit(parts)` applied: the same order, the
    mimetype first and stored, every other part as it was stored."""
    import zipfile
    src = zipfile.ZipFile(io.BytesIO(data))
    stored = {i.filename for i in src.infolist() if i.compress_type == zipfile.ZIP_STORED}
    parts = {i.filename: src.read(i.filename) for i in src.infolist()}
    edit(parts)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, body in parts.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 5, 2, 9, 10, 0))
            info.compress_type = zipfile.ZIP_STORED if name in stored or name.endswith('/') else zipfile.ZIP_DEFLATED
            z.writestr(info, body)
    return buf.getvalue()


def odf_signature(parts):
    """A document signature as LibreOffice writes it (XAdES), with the signer's certificate."""
    import base64
    import datetime
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'María López'), x509.NameAttribute(NameOID.ORGANIZATION_NAME, 'Fotos María SL'),
                      x509.NameAttribute(NameOID.COUNTRY_NAME, 'ES')])
    when = datetime.datetime(2026, 5, 2, 7, 10, tzinfo=datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key()).serial_number(20260502)
            .not_valid_before(when).not_valid_after(when + datetime.timedelta(days=730)).sign(key, hashes.SHA256()))
    der = cert.public_bytes(serialization.Encoding.DER)
    b64 = lambda b: base64.b64encode(b).decode()
    refs = ''.join(f'<Reference URI="{n}"><Transforms><Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/></Transforms>'
                   f'<DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><DigestValue>{b64(hashlib.sha256(parts[n]).digest())}</DigestValue></Reference>'
                   for n in ('content.xml', 'styles.xml', 'meta.xml', 'settings.xml', 'manifest.rdf'))
    return (XML + '<document-signatures xmlns="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0">'
            '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#" Id="ID_0b5e2c3d4f">'
            '<SignedInfo><CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>'
            f'<SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>{refs}</SignedInfo>'
            f'<SignatureValue>{b64(bytes(64))}</SignatureValue>'
            '<KeyInfo><X509Data><X509IssuerSerial><X509IssuerName>C=ES,O=Fotos María SL,CN=María López</X509IssuerName>'
            f'<X509SerialNumber>20260502</X509SerialNumber></X509IssuerSerial><X509Certificate>{b64(der)}</X509Certificate></X509Data></KeyInfo>'
            '<Object><SignatureProperties><SignatureProperty Id="idSignTime" Target="#ID_0b5e2c3d4f">'
            '<dc:date xmlns:dc="http://purl.org/dc/elements/1.1/">2026-05-02T09:10:00.000000000</dc:date>'
            '</SignatureProperty></SignatureProperties></Object></Signature></document-signatures>').encode()


def make_odf_documents():
    """letter.docx, accounts.xlsx and slides.pptx opened and saved by LibreOffice as OpenDocument:
    the properties, the comments, the tracked changes and the photo come along, as when people
    save them in LibreOffice. The letter also gets a named printer, a signature and a photo that
    no page shows; protected.odt is saved with a password."""
    camera = open(os.path.join(OUT, 'camera.jpg'), 'rb').read()
    with tempfile.TemporaryDirectory() as tmp:
        letter = soffice_save_as(os.path.join(OTHER, 'letter.docx'), 'odt', tmp)
        accounts = soffice_save_as(os.path.join(OTHER, 'accounts.xlsx'), 'ods', tmp)
        slides = soffice_save_as(os.path.join(OTHER, 'slides.pptx'), 'odp', tmp)
        # A spreadsheet with a chart: LibreOffice keeps the chart as a document of its own inside.
        import openpyxl
        from openpyxl.chart import BarChart, Reference
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = 'Ventas'
        for row in [('Mes', 'Ventas'), ('Enero', 120), ('Febrero', 95), ('Marzo', 160)]:
            ws.append(row)
        bars = BarChart()
        bars.title = 'Ventas del trimestre'
        bars.add_data(Reference(ws, min_col=2, min_row=1, max_row=4), titles_from_data=True)
        bars.set_categories(Reference(ws, min_col=1, min_row=2, max_row=4))
        ws.add_chart(bars, 'D2')
        wb.properties.creator = 'Mar\u00eda L\u00f3pez'
        wb.save(os.path.join(tmp, 'chart.xlsx'))
        chart = soffice_save_as(os.path.join(tmp, 'chart.xlsx'), 'ods', tmp)

    printer = '\\\\MARIA-PC\\HP LaserJet Pro M404'
    setup = (struct.pack('<HH', 0x019a, 0x534a) + printer.encode().ljust(64, b'\0') + b'HP Universal Printing PCL 6'.ljust(32, b'\0') +
             b'\0' * 16 + b'COMPAT_DUPLEX_MODE=DuplexOff\0')

    def letter_edits(parts):
        import base64
        settings = parts['settings.xml'].decode()
        settings = settings.replace('config:name="PrinterName" config:type="string">Generic Printer<',
                                    f'config:name="PrinterName" config:type="string">{printer}<')
        assert printer in settings
        item = f'<config:config-item config:name="PrinterSetup" config:type="base64Binary">{base64.b64encode(setup).decode()}</config:config-item>'
        if 'config:name="PrinterSetup"' in settings:
            settings = re.sub(r'<config:config-item config:name="PrinterSetup"[^>]*?(/>|>[^<]*</config:config-item>)', lambda _: item, settings)
        else:
            settings = settings.replace('<config:config-item config:name="PrinterName"', item + '<config:config-item config:name="PrinterName"', 1)
        parts['settings.xml'] = settings.encode()
        # A photo taken out of the text but left in the file, still listed in the manifest.
        parts['Pictures/borrada.jpg'] = camera
        manifest = parts['META-INF/manifest.xml'].decode()
        parts['META-INF/manifest.xml'] = manifest.replace(' <manifest:file-entry manifest:full-path="Thumbnails/',
                                                          ' <manifest:file-entry manifest:full-path="Pictures/borrada.jpg" manifest:media-type="image/jpeg"/>\n'
                                                          ' <manifest:file-entry manifest:full-path="Thumbnails/', 1).encode()
        assert b'borrada' in parts['META-INF/manifest.xml']
        # The signature goes last, as LibreOffice adds it when signing.
        parts['META-INF/documentsignatures.xml'] = odf_signature(parts)

    write_other('letter.odt', edit_package(letter, letter_edits))
    write_other('accounts.ods', accounts)
    write_other('slides.odp', slides)
    write_other('chart.ods', chart)
    make_protected_odt()


def make_protected_odt():
    """report.docx saved by LibreOffice with a password (the parts are encrypted with AES)."""
    script = r'''
import os, subprocess, sys, tempfile, time
import uno
from com.sun.star.beans import PropertyValue

def prop(name, value):
    p = PropertyValue()
    p.Name, p.Value = name, value
    return p

src, dst = sys.argv[1], sys.argv[2]
with tempfile.TemporaryDirectory() as tmp:
    pipe = 'lookr%d' % os.getpid()
    office = subprocess.Popen(['soffice', '-env:UserInstallation=file://' + os.path.join(tmp, 'profile'), '--headless', '--invisible', '--norestore',
                               '--accept=pipe,name=%s;urp;' % pipe], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        local = uno.getComponentContext()
        resolver = local.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver', local)
        for _ in range(240):
            try:
                ctx = resolver.resolve('uno:pipe,name=%s;urp;StarOffice.ComponentContext' % pipe)
                break
            except Exception:
                time.sleep(0.5)
        desktop = ctx.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop', ctx)
        doc = desktop.loadComponentFromURL(uno.systemPathToFileUrl(src), '_blank', 0, (prop('Hidden', True),))
        doc.storeToURL(uno.systemPathToFileUrl(dst), (prop('FilterName', 'writer8'), prop('Password', 'Fiesta2026')))
        doc.close(True)
        try:
            desktop.terminate()
        except Exception:
            pass
    finally:
        try:
            office.wait(timeout=60)
        except subprocess.TimeoutExpired:
            office.kill()
'''
    with tempfile.TemporaryDirectory() as tmp:
        dst = os.path.join(tmp, 'protected.odt')
        # The system Python, which has LibreOffice's `uno` module.
        subprocess.run(['/usr/bin/python3', '-c', script, os.path.join(OTHER, 'report.docx'), dst], check=True, timeout=300)
        data = open(dst, 'rb').read()
    write_other('protected.odt', data)


def make_other_files():
    write_other('document.pdf', make_pdf())
    # The app's PDF example: the same document without the script.
    with open(os.path.join(EXAMPLES, 'informe.pdf'), 'wb') as f:
        f.write(make_pdf(javascript=False))
    make_docx()
    make_xlsm()
    make_office_documents()
    make_odf_documents()
    make_odt()
    make_archive_zip()
    make_mp3()
    make_tagged_audio()
    make_tiff()
    make_doc()
    make_text_files()
    make_tarballs()
    make_pdfs()


def main():
    os.makedirs(OUT, exist_ok=True)
    make_camera_jpeg()
    make_a1111_png()
    make_comfy_png()
    make_novelai_png()
    make_midjourney_png()
    make_photo_webp()
    make_simple_webp()
    make_c2pa_ai_png()
    make_c2pa_camera_jpeg()
    make_c2pa_edit_webp()
    make_animated_gif()
    make_ai_gif87a()
    make_inkscape_svg()
    make_illustrator_svg()
    make_sketch_svgz()
    make_heic()
    make_avif()
    make_mp4()
    make_ai_prompt_mp4()
    make_mov()
    make_m4a()
    make_other_files()
    make_examples()


if __name__ == '__main__':
    import sys
    # `make_fixtures.py pdf` makes only the PDF files (they use letter.docx and camera.jpg).
    if sys.argv[1:] == ['pdf']:
        make_pdfs()
    # `make_fixtures.py c2pa-pdf` makes only the PDF files with Content Credentials.
    elif sys.argv[1:] == ['c2pa-pdf']:
        make_c2pa_pdfs()
    # `make_fixtures.py odf` makes only the OpenDocument files (from letter.docx, accounts.xlsx,
    # slides.pptx and report.docx).
    elif sys.argv[1:] == ['odf']:
        make_odf_documents()
    else:
        main()
