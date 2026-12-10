#!/usr/bin/env python3
"""Generates the test images in tests/fixtures/generated/.

Requires Pillow. The C2PA samples also need the `cryptography` package.
The EXIF, IPTC, JUMBF and CBOR writers here are written independently from the
TypeScript code, so the tests check the engine against a second implementation.

All names, keys and coordinates are fake.
"""

import hashlib
import io
import json
import os
import struct
import uuid as uuidlib

from PIL import Image, ImageCms, ImageDraw, PngImagePlugin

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


def camera_exif(thumb, little=True, with_thumb=True):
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
        (0xA002, LONG, [320]),
        (0xA003, LONG, [240]),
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


def manifest(org, generator, assertions):
    key, cert = make_signer(org)
    label = f'urn:c2pa:{uuidlib.uuid5(uuidlib.NAMESPACE_URL, org)}'
    store = superbox(UUID_ASSERTIONS, 'c2pa.assertions', assertions)
    claim_obj = {
        'instanceID': 'xmp:iid:' + str(uuidlib.UUID(int=12345)),
        'claim_generator_info': {'name': generator, 'version': '1.0'},
        'signature': 'self#jumbf=c2pa.signature',
        'created_assertions': [{'url': 'self#jumbf=c2pa.assertions/c2pa.actions.v2', 'hash': b'\x00' * 32}],
        'dc:title': 'image',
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


def make_camera_jpeg():
    img = base_image(320, 240)
    # The thumbnail shows the photo before it was cropped (a different picture).
    original = base_image(400, 300, seed=3)
    ImageDraw.Draw(original).text((20, 250), 'ANTES DEL RECORTE', fill=(255, 0, 0))
    thumb = jpeg_bytes(original.resize((160, 120)))
    exif = camera_exif(thumb, little=False)
    jpeg = jpeg_bytes(img, icc_profile=srgb_icc(), comment=b'Editado en el PC de MARIA-PC')
    jpeg = insert_after_soi(jpeg, [
        jpeg_segment(0xE1, b'Exif\0\0' + exif),
        jpeg_segment(0xE1, b'http://ns.adobe.com/xap/1.0/\0' + CAMERA_XMP),
        jpeg_segment(0xED, photoshop_app13()),
        jpeg_segment(0xEC, b'Ducky\x00\x01\x00\x04\x00\x00\x00\x50\x00\x00'),
    ])
    # A "motion photo" video appended after the end of the image.
    video = struct.pack('>I', 24) + b'ftypmp42' + b'\0\0\0\0' + b'mp42isom' + bytes(range(256)) * 8
    write('camera.jpg', jpeg + video)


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


if __name__ == '__main__':
    main()
