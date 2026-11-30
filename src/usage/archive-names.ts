/**
 * Names shared by the archive binding and the config ownership code. It imports nothing: config
 * ownership sits on the proxy's core request path and must not pull in the binding's schema setup.
 */
export const ARCHIVE_MARKER_FILENAME = "usage-store.json";
