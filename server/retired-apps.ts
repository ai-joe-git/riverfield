// Retired H3 engines still own their History. Anything that would submit one of them again is
// redirected to the DWD UltraFrame app that replaces it, so an old production or an explicit
// caller never reopens the parked pi-H3/Flash graphs.
export const RETIRED_H3_APPS: Readonly<Record<string, string>> = Object.freeze({
  "h3-piflow-director": "h3-dwd-director",
  "h3-studio-director-flash": "h3-dwd-director",
  "studio-director": "h3-dwd-director",
  "h3-piflow-t2v": "h3-dwd-t2v",
  "h3-piflow-i2v": "h3-dwd-i2v",
  "h3-piflow-flf2v": "h3-dwd-flf2v",
  "h3-piflow-r2v": "h3-dwd-ultraframe",
  "h3-r2v": "h3-dwd-ultraframe",
  "h3-r2v-flash": "h3-dwd-ultraframe",
  "h3-r2v-flex": "h3-dwd-ultraframe",
  "h3-video": "h3-dwd-ultraframe",
  "h3-video-flash": "h3-dwd-ultraframe",
  "h3-video-turbo": "h3-dwd-ultraframe",
  "h3-long-shot": "h3-dwd-ultraframe",
  "h3-photo": "h3-dwd-i2v",
  "h3-photo-turbo": "h3-dwd-i2v",
  "h3-i2v-flash": "h3-dwd-i2v",
  "h3-flf2v-flash": "h3-dwd-flf2v",
});

/** The app that should render a retired engine's work now. */
export const currentVideoApp = (id: string): string => RETIRED_H3_APPS[id] ?? id;
