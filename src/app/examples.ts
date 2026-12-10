// Sample files for trying Lookr without using your own. The build puts them inside the page as data:
// URLs (the page cannot fetch anything, not even from its own site), and only when they are asked for.

import photoUrl from '../examples/camera.jpg?url';

export interface Example {
  id: 'camera' | 'comfy' | 'c2pa' | 'pdf';
  name: string;
  type: string;
  load: () => Promise<{ default: string }>;
}

export const EXAMPLES: Example[] = [
  { id: 'camera', name: 'IMG_20260501_102030.jpg', type: 'image/jpeg', load: () => import('../examples/camera.jpg?inline') },
  { id: 'comfy', name: 'ComfyUI_00042_.png', type: 'image/png', load: () => import('../examples/ai-comfyui.png?inline') },
  { id: 'c2pa', name: 'retrato-editado.webp', type: 'image/webp', load: () => import('../examples/c2pa-edit.webp?inline') },
  { id: 'pdf', name: 'informe.pdf', type: 'application/pdf', load: () => import('../examples/informe.pdf?inline') },
];

/** The example photo, to show on the home page. */
export const EXAMPLE_PHOTO: string = photoUrl;

export async function exampleFile(ex: Example): Promise<File> {
  const { default: url } = await ex.load();
  const bin = atob(url.slice(url.indexOf(',') + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], ex.name, { type: ex.type });
}
