import { useEffect, useState } from 'preact/hooks';
import type { Preview } from '../core';

/** Shows an image stored inside the file (EXIF thumbnail, C2PA thumbnail…). */
export function Thumb({ preview, alt }: { preview: Preview; alt: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const u = URL.createObjectURL(new Blob([preview.bytes as Uint8Array<ArrayBuffer>], { type: preview.mime }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [preview]);
  return url ? <img class="thumb" src={url} alt={alt} /> : null;
}
