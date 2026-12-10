/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Link to the source code, set by the GitHub Pages workflow. */
  readonly VITE_REPO_URL?: string;
  /** Address of the published site (for link previews), set by the GitHub Pages workflow. */
  readonly VITE_SITE_URL?: string;
}
