export interface EnvConfig {
  domain: string;
  apiKey?: string;
  headers?: Record<string, string>;
  clientId: string;
  clientSecret: string;
  signinUrl: string;
  signupUrl: string;
  signinRedirectUrl?: string;
  locale?: string;
}
