/**
 * The React bindings, re-exported.
 *
 * Client-side usage in a Next.js app is exactly @pontive/pontkit-react; what
 * this package adds is the server-side auth proxy, which lives under the
 * `/server` subpath because it must never reach the browser bundle.
 */
export * from '@pontive/pontkit-react';
