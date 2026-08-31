// src/virtual-web-components.ts
//
// Placeholders for TypeScript and Rollup. The real elements are defined by
// `window.customElements` once the core SDK loads from the CDN; nothing here is
// ever instantiated.
//
// They extend a guarded base rather than `HTMLElement` directly, and that is the
// whole reason this file has any logic in it. A class declaration is evaluated
// when the MODULE is evaluated — `extends HTMLElement` is a runtime expression,
// not a type — so on a server, where there is no DOM, merely importing anything
// that reaches this file threw `ReferenceError: HTMLElement is not defined`.
//
// That made the React entry unimportable under any server renderer. Next.js in
// particular renders client components on the server too, so `"use client"` was
// no defence: every consumer had to wrap each widget in
// `dynamic(..., { ssr: false })` to keep the import out of the server bundle —
// boilerplate in their code to work around a line in ours.
//
// The stand-in is never subclassed into anything that runs. On a server these
// classes are inert placeholders that satisfy the type parameters of `wrap()`
// and nothing else; in a browser the real `HTMLElement` is used, so custom
// element semantics are unchanged.
const ElementBase: typeof HTMLElement =
  typeof HTMLElement !== "undefined"
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement);

export class SbProvider extends ElementBase {}
export class SbSignedIn extends ElementBase {}
export class SbAuthState extends ElementBase {}
export class SbSignedOut extends ElementBase {}
export class SbPreview extends ElementBase {}
export class SbLayout extends ElementBase {}
export class SbAccountSettings extends ElementBase {}
export class SbMemberManagement extends ElementBase {}
export class SbNavUser extends ElementBase {}
export class SbAuthenticated extends ElementBase {}
export class SbSignUp extends ElementBase {}
export class SbSignIn extends ElementBase {}
export class SbAccountInfo extends ElementBase {}
export class SbLocationInfo extends ElementBase {}
export class SbUrlsInfo extends ElementBase {}
export class SbPersonalInfo extends ElementBase {}
