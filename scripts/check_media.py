#!/usr/bin/env python3
"""Describes HEIF/AVIF images and MP4/MOV videos with tools other than Lookr, as an independent check.

Usage: check_media.py FILE [FILE...]
Prints one JSON object per file.

- HEIF/AVIF: the item structure read by a small parser written here (not Lookr's), the coded data
  of the primary image, its decoded pixels (HEVC with ffmpeg, AV1 with Pillow) and libheif's view
  of the size (ImageMagick `identify -ping`).
- MP4/MOV: streams and tags as ffprobe reads them, and a hash of every decoded audio and video frame.
"""

import hashlib
import json
import struct
import subprocess
import sys


def boxes(d, start, end):
    o = start
    while o + 8 <= end:
        size, typ = struct.unpack('>I4s', d[o:o + 8])
        hdr = 8
        if size == 1:
            size, = struct.unpack('>Q', d[o + 8:o + 16])
            hdr = 16
        elif size == 0:
            size = end - o
        if size < hdr or o + size > end:
            raise ValueError(f'bad box at {o}')
        yield typ.decode('latin1'), o, o + size, o + hdr
        o += size


def heif(path):
    d = open(path, 'rb').read()
    top = list(boxes(d, 0, len(d)))
    meta = next(b for b in top if b[0] == 'meta')
    kids = {t: (s, e, body) for t, s, e, body in boxes(d, meta[3] + 4, meta[2])}
    items, refs, props, assoc, locs = {}, [], [], {}, {}
    s, e, body = kids['iinf']
    v = d[body]
    p = body + 4 + (2 if v == 0 else 4)
    for t, s2, e2, b2 in boxes(d, p, e):
        ver = d[b2]
        q = b2 + 4
        item_id = struct.unpack('>H', d[q:q + 2])[0] if ver == 2 else struct.unpack('>I', d[q:q + 4])[0]
        q += 2 if ver == 2 else 4
        q += 2
        typ = d[q:q + 4].decode('latin1')
        q += 4
        name_end = d.index(b'\0', q, e2)
        ctype = d[name_end + 1:d.index(b'\0', name_end + 1, e2)].decode() if typ == 'mime' else ''
        items[item_id] = typ + (f' {ctype}' if ctype else '')
    if 'iref' in kids:
        s, e, body = kids['iref']
        w = 2 if d[body] == 0 else 4
        for t, s2, e2, b2 in boxes(d, body + 4, e):
            frm = int.from_bytes(d[b2:b2 + w], 'big')
            n, = struct.unpack('>H', d[b2 + w:b2 + w + 2])
            to = [int.from_bytes(d[b2 + w + 2 + i * w:b2 + w + 2 + (i + 1) * w], 'big') for i in range(n)]
            refs.append([t, frm, to])
    s, e, body = kids['iprp']
    for t, s2, e2, b2 in boxes(d, body, e):
        if t == 'ipco':
            props = [(pt, d[ps:pe]) for pt, ps, pe, pb in boxes(d, b2, e2)]
        elif t == 'ipma':
            ver, flags = d[b2], int.from_bytes(d[b2 + 1:b2 + 4], 'big')
            q = b2 + 4
            n, = struct.unpack('>I', d[q:q + 4])
            q += 4
            for _ in range(n):
                if ver < 1:
                    item_id, = struct.unpack('>H', d[q:q + 2])
                    q += 2
                else:
                    item_id, = struct.unpack('>I', d[q:q + 4])
                    q += 4
                count = d[q]
                q += 1
                lst = []
                for _ in range(count):
                    if flags & 1:
                        x, = struct.unpack('>H', d[q:q + 2])
                        q += 2
                        lst.append(x & 0x7FFF)
                    else:
                        lst.append(d[q] & 0x7F)
                        q += 1
                assoc[item_id] = lst
    s, e, body = kids['iloc']
    ver = d[body]
    q = body + 4
    off_size, len_size = d[q] >> 4, d[q] & 15
    base_size, idx_size = d[q + 1] >> 4, (d[q + 1] & 15) if ver in (1, 2) else 0
    q += 2
    count = struct.unpack('>H', d[q:q + 2])[0] if ver < 2 else struct.unpack('>I', d[q:q + 4])[0]
    q += 2 if ver < 2 else 4
    idat = kids.get('idat')
    for _ in range(count):
        if ver < 2:
            item_id, = struct.unpack('>H', d[q:q + 2])
            q += 2
        else:
            item_id, = struct.unpack('>I', d[q:q + 4])
            q += 4
        method = 0
        if ver in (1, 2):
            method = struct.unpack('>H', d[q:q + 2])[0] & 15
            q += 2
        q += 2
        base = int.from_bytes(d[q:q + base_size], 'big')
        q += base_size
        n, = struct.unpack('>H', d[q:q + 2])
        q += 2
        data = b''
        for _ in range(n):
            q += idx_size
            off = base + int.from_bytes(d[q:q + off_size], 'big')
            q += off_size
            ln = int.from_bytes(d[q:q + len_size], 'big')
            q += len_size
            src = off + (idat[2] if method == 1 else 0)
            data += d[src:src + ln]
        locs[item_id] = data
    pitm = kids['pitm']
    primary = struct.unpack('>H', d[pitm[2] + 4:pitm[2] + 6])[0]
    prim_props = {props[i - 1][0]: props[i - 1][1] for i in assoc.get(primary, [])}
    out = {
        'kind': 'heif',
        'top': [b[0] for b in top],
        'items': {str(k): v for k, v in sorted(items.items())},
        'refs': sorted(refs),
        'primary': primary,
        'primary_type': items[primary],
        'primary_data': hashlib.sha256(locs[primary]).hexdigest(),
        'primary_props': {k: hashlib.sha256(v).hexdigest() for k, v in sorted(prim_props.items())},
        'exif_items': sum(1 for v in items.values() if v == 'Exif'),
        'xmp_items': sum(1 for v in items.values() if v.startswith('mime application/rdf+xml')),
        'thumbnails': sum(1 for r in refs if r[0] == 'thmb'),
        'has_c2pa': any(d[s + 8:s + 24] == bytes.fromhex('d8fec3d61b0e483c92975828877ec481') for t, s, e, b in top if t == 'uuid'),
        'text': [],
    }
    out['gps_tags'] = []
    for k, v in locs.items():
        if items.get(k) == 'Exif' or items.get(k, '').startswith('mime'):
            out['text'].append(v.decode('latin1'))
        if items.get(k) == 'Exif' and len(v) > 4:
            # An Exif item starts with the offset of the TIFF header; Pillow reads the rest.
            from PIL import Image
            offset, = struct.unpack('>I', v[:4])
            exif = Image.Exif()
            exif.load(v[4 + offset:])
            out['gps_tags'] += sorted(exif.get_ifd(0x8825).keys())
    if items[primary] == 'hvc1':
        # The coded picture as an Annex B stream, decoded by ffmpeg.
        cfg = prim_props['hvcC'][8:]
        p = 23
        annexb = b''
        for _ in range(cfg[22]):
            n, = struct.unpack('>H', cfg[p + 1:p + 3])
            p += 3
            for _ in range(n):
                ln, = struct.unpack('>H', cfg[p:p + 2])
                annexb += b'\0\0\0\1' + cfg[p + 2:p + 2 + ln]
                p += 2 + ln
        data = locs[primary]
        p = 0
        while p < len(data):
            ln, = struct.unpack('>I', data[p:p + 4])
            annexb += b'\0\0\0\1' + data[p + 4:p + 4 + ln]
            p += 4 + ln
        r = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'hevc', '-i', '-', '-f', 'framemd5', '-'], input=annexb, capture_output=True)
        out['decoded'] = [l for l in r.stdout.decode().splitlines() if not l.startswith('#')]
        out['decode_errors'] = r.stderr.decode()
    else:
        from PIL import Image
        with Image.open(path) as im:
            im.load()
            out['decoded'] = [hashlib.sha256(im.tobytes()).hexdigest(), list(im.size)]
            out['decode_errors'] = ''
    r = subprocess.run(['identify', '-ping', '-format', '%w %h', path], capture_output=True, text=True)
    out['libheif_size'] = r.stdout.strip()
    out['libheif_errors'] = r.stderr.strip()
    return out


def video(path):
    probe = subprocess.run(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], capture_output=True, text=True)
    info = json.loads(probe.stdout or '{}')
    streams = [
        {k: s.get(k) for k in ('codec_type', 'codec_name', 'codec_tag_string', 'width', 'height', 'sample_rate', 'channels', 'nb_frames', 'duration', 'time_base')}
        for s in info.get('streams', [])
    ]
    tags = dict(info.get('format', {}).get('tags', {}))
    for s in info.get('streams', []):
        for k, v in s.get('tags', {}).items():
            tags[f'stream{s["index"]}:{k}'] = v
    frames = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-map', '0:v?', '-map', '0:a?', '-f', 'framemd5', '-'], capture_output=True)
    return {
        'kind': 'video',
        'streams': streams,
        'tags': tags,
        'frames': hashlib.sha256(b'\n'.join(l for l in frames.stdout.splitlines() if not l.startswith(b'#'))).hexdigest(),
        'frame_count': sum(1 for l in frames.stdout.splitlines() if l and not l.startswith(b'#')),
        'errors': (probe.stderr + frames.stderr.decode()).strip(),
    }


def describe(path):
    with open(path, 'rb') as f:
        head = f.read(64)
    brand = head[8:12]
    if head[4:8] == b'ftyp' and brand in (b'heic', b'heix', b'mif1', b'avif', b'msf1'):
        return heif(path)
    return video(path)


if __name__ == '__main__':
    for p in sys.argv[1:]:
        print(json.dumps(describe(p)))
