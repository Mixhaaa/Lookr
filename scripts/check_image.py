#!/usr/bin/env python3
"""Describes images with Pillow, as an independent check of Lookr's output.

Usage: check_image.py FILE [FILE...]
Prints one JSON object per file: pixel hash, size, EXIF/GPS tags, ICC, XMP and text chunks.
"""

import hashlib
import json
import sys

from PIL import Image


def describe(path):
    with Image.open(path) as im:
        im.load()
        exif = im.getexif()
        info = im.info
        icc = info.get('icc_profile')
        xmp = info.get('xmp') or info.get('XML:com.adobe.xmp')
        frames = getattr(im, 'n_frames', 1)
        pixels = hashlib.sha256(im.tobytes())
        durations = []
        # Every frame of an animation, as displayed (Pillow applies the disposal rules).
        for i in range(1, frames):
            im.seek(i)
            im.load()
            pixels.update(im.convert('RGBA').tobytes())
            durations.append(im.info.get('duration'))
        if frames > 1:
            im.seek(0)
        return {
            'format': im.format,
            'size': list(im.size),
            'mode': im.mode,
            'frames': frames,
            'pixels': pixels.hexdigest(),
            'durations': durations,
            'loop': info.get('loop'),
            'exif_tags': sorted(int(k) for k in exif.keys()),
            'exif_sub_tags': sorted(int(k) for k in exif.get_ifd(0x8769).keys()),
            'gps_tags': sorted(int(k) for k in exif.get_ifd(0x8825).keys()),
            'orientation': exif.get(0x0112),
            'icc': hashlib.sha256(icc).hexdigest() if icc else None,
            'xmp': len(xmp) if xmp else 0,
            'comment': bool(info.get('comment')),
            'photoshop': bool(info.get('photoshop')),
            'app_markers': sorted({m for m, _ in getattr(im, 'applist', [])}),
            'text_keys': sorted(getattr(im, 'text', {}).keys()) if im.format == 'PNG' else [],
        }


if __name__ == '__main__':
    for p in sys.argv[1:]:
        print(json.dumps(describe(p)))
