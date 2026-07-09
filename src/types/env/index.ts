export interface EnvConfig {
  domain: string;
  apiKey?: string;
  headers?: Record<string, string>;
  appId: string;
  clientSecret: string;
  signinUrl: string;
  signupUrl: string;
  signinRedirectUrl?: string;
  locale?: string;
  apiBaseUrl?: string;
  projectId?: string;
}
