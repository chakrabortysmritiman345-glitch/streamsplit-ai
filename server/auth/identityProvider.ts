import type { IdentityProviderType } from '../../src/types/streamsplit.ts';

export interface VerifiedExternalIdentity {
  provider: IdentityProviderType;
  providerUid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  signInProvider: string;
  authTimeSec: number;
  issuedAtSec: number;
  mfaVerified: boolean;
  mfaFactors: string[];
}

export interface IdentityProviderAdapter {
  readonly providerType: IdentityProviderType;
  isConfigured(): boolean;
  verifyIdToken(token: string, options?: { checkRevoked?: boolean }): Promise<VerifiedExternalIdentity>;
}

/**
 * Future-ready Enterprise OIDC / SSO adapter stub (Okta, Entra ID, Google Workspace OIDC).
 * Keeps StreamSplit's internal user IDs (USR-*) and org memberships decoupled from the IdP.
 */
export class EnterpriseOidcProvider implements IdentityProviderAdapter {
  readonly providerType: IdentityProviderType = 'enterprise_oidc';

  isConfigured(): boolean {
    return Boolean(process.env.OIDC_ISSUER_URL?.trim() && process.env.OIDC_CLIENT_ID?.trim());
  }

  async verifyIdToken(_token: string): Promise<VerifiedExternalIdentity> {
    if (!this.isConfigured()) {
      throw new Error(
        'Enterprise OIDC provider is not configured (set OIDC_ISSUER_URL and OIDC_CLIENT_ID to enable SSO).'
      );
    }
    throw new Error(
      'Enterprise OIDC token verification is reserved for enterprise SSO deployment and is not active in this build.'
    );
  }
}

export const enterpriseOidcProvider = new EnterpriseOidcProvider();
