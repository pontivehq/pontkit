export interface EnvConfig {
  domain: string;
  headers?: Record<string, string>;
  appId: string;
  signinUrl: string;
  signupUrl: string;
  signinRedirectUrl?: string;
  locales?: string;
  apiBaseUrl: string;
  projectId: string;
}
