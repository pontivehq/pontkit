import { AccountInfoProps, LayoutProps, LocationInfoProps, PersonalInfoProps, PreviewProps, ProviderProps, SignInProps, SignUpProps, UrlsInfoProps, NavUserProps, AccountSettingsProps, MemberManagementProps } from './types';
import { AuthService } from '@pontive/oidc-client';
import { PontProvider, PreviewComponent as PontPreview, PontKitLayout as PontLayout, PontAccountSettings, PontSignUp, PontSignIn, PontAccountInfo, PontLocationInfo, PontUrlsInfo, PontPersonalInfo, PontNavUser, PontMemberManagement } from '@pontive/pontkit-core';
export declare function openAccountSettingsModalAsync(): Promise<void>;
export declare function closeAccountSettingsModalAsync(): Promise<void>;
export declare function opeMemberManagementModalAsync(): Promise<void>;
export declare function closeMemberManagementModalAsync(): Promise<void>;
export declare function setLocales(locales: string): Promise<void>;
export declare function useAuthProvider(): AuthService | null;
/**
 * Configures the SDK, and publishes the session to React.
 *
 * The element half is unchanged — `env` still travels to `<pont-provider>` through
 * `wrap()`, and the widgets still read everything they need from its Lit
 * contexts. What is added is the second audience: `<SignedIn>` and
 * `<SignedOut>` are ordinary React components now, so they need the session as
 * React context rather than as a Lit context only custom elements can see.
 *
 * Both come from the same value. The provider dispatches `pont:auth-changed`
 * whenever it writes its auth state, and this listens on the element it just
 * rendered.
 */
export declare const Provider: import('react').ForwardRefExoticComponent<ProviderProps & import('react').RefAttributes<PontProvider>>;
export declare const Preview: import('react').ForwardRefExoticComponent<Omit<PreviewProps & import('react').RefAttributes<PontPreview> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontPreview>>;
export declare const Layout: import('react').ForwardRefExoticComponent<Omit<LayoutProps & import('react').RefAttributes<PontLayout> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontLayout>>;
export declare const Signin: import('react').ForwardRefExoticComponent<Omit<SignInProps & import('react').RefAttributes<PontSignIn> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontSignIn>>;
export declare const Signup: import('react').ForwardRefExoticComponent<Omit<SignUpProps & import('react').RefAttributes<PontSignUp> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontSignUp>>;
export declare const AccountSettings: import('react').ForwardRefExoticComponent<Omit<AccountSettingsProps & import('react').RefAttributes<PontAccountSettings> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontAccountSettings>>;
export declare const MemberManagement: import('react').ForwardRefExoticComponent<Omit<MemberManagementProps & import('react').RefAttributes<PontMemberManagement> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontMemberManagement>>;
export declare const NavUser: import('react').ForwardRefExoticComponent<Omit<NavUserProps & import('react').RefAttributes<PontNavUser> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontNavUser>>;
export declare const AccountInfo: import('react').ForwardRefExoticComponent<Omit<AccountInfoProps & import('react').RefAttributes<PontAccountInfo> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontAccountInfo>>;
export declare const LocationInfo: import('react').ForwardRefExoticComponent<Omit<LocationInfoProps & import('react').RefAttributes<PontLocationInfo> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontLocationInfo>>;
export declare const UrlsInfo: import('react').ForwardRefExoticComponent<Omit<UrlsInfoProps & import('react').RefAttributes<PontUrlsInfo> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontUrlsInfo>>;
export declare const PersonalInfo: import('react').ForwardRefExoticComponent<Omit<PersonalInfoProps & import('react').RefAttributes<PontPersonalInfo> & {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
}, "ref"> & import('react').RefAttributes<PontPersonalInfo>>;
/**
 * `<SignedIn>` and `<SignedOut>` are React components rather than wrappers over
 * `<pont-signed-in>` / `<pont-signed-out>`, which cached their children on connect
 * and re-rendered them inside a `<div>` of their own — DOM React believed it
 * still owned. See ./auth.ts. The elements remain for the web-components entry.
 */
export { Authenticated, AuthResolved, SignedIn, SignedOut, useAuthState, useEnvConfig, } from './auth';
export type { AuthenticatedProps, ControlProps } from './auth';
