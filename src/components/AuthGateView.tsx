import React, { useState } from 'react';
import { ArrowRight, KeyRound, Loader2, Lock, ShieldCheck } from 'lucide-react';
import {
  isFirebaseClientConfigured,
  sendFirebasePasswordReset,
  signInWithFirebaseGoogle,
} from '../lib/firebaseClient';
import type {
  FirebaseAuthCapabilityStatus,
  OrgMembership,
  Organisation,
  UserProfile,
} from '../types/streamsplit';
import { BrandLogo } from './BrandLogo';

interface AuthGateViewProps {
  hasExistingUsers: boolean;
  legacyLocalAuthAllowed: boolean;
  standaloneModeAllowed: boolean;
  migrationWindowActive: boolean;
  firebaseStatus: FirebaseAuthCapabilityStatus | null;
  onAuthenticated: (payload: {
    csrfToken: string | null;
    user: UserProfile;
    memberships: OrgMembership[];
    activeOrgId: string | null;
  }) => void;
  onContinueQuickEngine?: () => void;
}

export const AuthGateView: React.FC<AuthGateViewProps> = ({
  hasExistingUsers,
  legacyLocalAuthAllowed,
  standaloneModeAllowed,
  migrationWindowActive,
  firebaseStatus,
  onAuthenticated,
  onContinueQuickEngine,
}) => {
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>(
    hasExistingUsers ? 'login' : 'register'
  );
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [orgName, setOrgName] = useState('');
  const [orgType, setOrgType] = useState<Organisation['org_type']>('studio');
  const [useSandbox, setUseSandbox] = useState(true);
  const [seedSandbox, setSeedSandbox] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [firebaseLoading, setFirebaseLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Safe explicit legacy-to-Firebase account linking state (never auto-merged by email)
  const [pendingLink, setPendingLink] = useState<{
    idToken: string;
    email: string;
  } | null>(null);
  const [linkLegacyPassword, setLinkLegacyPassword] = useState('');

  const firebaseAvailable = Boolean(
    firebaseStatus?.configured && isFirebaseClientConfigured()
  );

  const handleFirebaseGoogleSignIn = async () => {
    setError(null);
    setNotice(null);
    setFirebaseLoading(true);
    try {
      const fbResult = await signInWithFirebaseGoogle();
      const res = await fetch('/api/auth/firebase/session', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken: fbResult.idToken,
          orgName: mode === 'register' ? orgName : undefined,
          orgType: mode === 'register' ? orgType : undefined,
          isSandbox: mode === 'register' ? useSandbox : undefined,
          seedSandbox: mode === 'register' ? useSandbox && seedSandbox : undefined,
        }),
      });
      const data = await res.json();
      if (res.status === 409 && data.code === 'ACCOUNT_LINK_REQUIRED') {
        setPendingLink({
          idToken: fbResult.idToken,
          email: data.email || fbResult.email,
        });
        setNotice(
          'An existing StreamSplit workspace account matches this verified email. Confirm your existing workspace password once to safely link your account to Firebase Auth.'
        );
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || 'Firebase sign-in failed.');
      }
      onAuthenticated({
        csrfToken: data.csrfToken || null,
        user: data.user,
        memberships: data.memberships || [],
        activeOrgId: data.activeOrgId || null,
      });
    } catch (err) {
      const message = (err as Error).message || 'Firebase sign-in failed.';
      if (!message.includes('auth/popup-closed-by-user')) {
        setError(message);
      }
    } finally {
      setFirebaseLoading(false);
    }
  };

  const handleCompleteAccountLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingLink) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/migration/link-firebase', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken: pendingLink.idToken,
          email: pendingLink.email,
          legacyPassword: linkLegacyPassword,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Unable to link existing account.');
      }
      setPendingLink(null);
      setLinkLegacyPassword('');
      onAuthenticated({
        csrfToken: data.csrfToken || null,
        user: data.user,
        memberships: data.memberships || [],
        activeOrgId: data.activeOrgId || null,
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handlePasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/password-reset/request', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Password reset request failed.');
      }
      if (firebaseAvailable) {
        try {
          await sendFirebasePasswordReset(email.trim());
        } catch {
          // Do not enumerate whether an email exists in Firebase Email/Password provider
        }
      }
      setNotice(
        data.message ||
          'If an account exists for this email, password recovery instructions have been issued.'
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'reset') {
      await handlePasswordReset(e);
      return;
    }
    setError(null);
    setNotice(null);
    setSubmitting(true);

    try {
      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const body =
        mode === 'login'
          ? { email, password }
          : {
              email,
              name,
              password,
              orgName,
              orgType,
              isSandbox: useSandbox,
              seedSandbox: useSandbox && seedSandbox,
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Authentication failed.');
      }
      onAuthenticated({
        csrfToken: data.csrfToken || null,
        user: data.user,
        memberships: data.memberships || [],
        activeOrgId: data.activeOrgId || null,
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#071426] ss-ambient-wave flex flex-col justify-center py-12 px-4 sm:px-6">
      <div className="max-w-5xl mx-auto w-full grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
        {/* Left: Brand Identity & Core Financial Guarantees */}
        <div className="lg:col-span-5 space-y-7">
          <div className="space-y-4">
            <BrandLogo variant="full" size="lg" />
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white leading-tight">
              Verifiable contract-to-math revenue intelligence.
            </h1>
            <p className="text-sm text-[#9BB7D0] leading-relaxed">
              Transform revenue-sharing contracts into deterministic waterfall rules, execute exact Python Decimal settlements, and verify every payment with cryptographic audit proof.
            </p>
          </div>

          <div className="border-t border-[#36A8B9]/20 pt-5 space-y-3 text-xs text-[#9BB7D0]">
            <div className="font-display font-semibold text-white text-sm">
              Platform Integrity Guarantees
            </div>
            <p className="leading-relaxed">
              Gemini compiles contract clauses into structured waterfall rules. Python Decimal executes every calculation to exact cent reconciliation.
            </p>
            <p className="leading-relaxed">
              Human approval gates and SHA-256 rules hashes prevent unverified payouts. Organisations enforce role-based access and strict workspace isolation.
            </p>
          </div>

          <div className="border-t border-[#36A8B9]/20 pt-5 space-y-2 text-xs text-[#7090AD]">
            <div className="flex items-center gap-2 font-medium text-[#C8DCEF]">
              <ShieldCheck className="w-4 h-4 text-[#00D9E8] shrink-0" />
              <span>HttpOnly Session & CSRF Protection</span>
            </div>
            <p className="leading-relaxed">
              Sessions use server-managed HttpOnly cookies with CSRF validation and immediate revocation. Zero session tokens are stored in browser storage.
            </p>
          </div>

          {standaloneModeAllowed && onContinueQuickEngine && (
            <div className="pt-1">
              <button
                type="button"
                onClick={onContinueQuickEngine}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#00D9E8] hover:text-white transition-colors cursor-pointer"
              >
                <span>Open standalone engine tools (development mode)</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Right: Authentication Card */}
        <div className="lg:col-span-7 ss-surface rounded-2xl p-6 sm:p-8 space-y-6">
          {pendingLink ? (
            <form onSubmit={handleCompleteAccountLink} className="space-y-4">
              <div className="flex items-center gap-2.5 text-sm font-semibold text-white">
                <KeyRound className="w-4 h-4 text-[#00D9E8]" />
                <span>Confirm Account Ownership to Link Firebase Auth</span>
              </div>
              <p className="text-xs text-[#9BB7D0] leading-relaxed">
                An existing workspace account for{' '}
                <strong className="font-mono text-white">{pendingLink.email}</strong> was found.
                Enter your existing StreamSplit workspace password once to safely link your account,
                contracts, and organisation roles to Firebase Auth.
              </p>

              {!migrationWindowActive && (
                <div className="p-3 bg-amber-500/12 border border-amber-500/30 rounded-lg text-xs text-amber-200">
                  Self-service migration linking is currently closed. Contact your organisation administrator.
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="link-legacy-password"
                  className="block text-xs font-medium text-[#C8DCEF]"
                >
                  Existing Workspace Password
                </label>
                <input
                  id="link-legacy-password"
                  type="password"
                  required
                  value={linkLegacyPassword}
                  onChange={(e) => setLinkLegacyPassword(e.target.value)}
                  placeholder="Enter your existing workspace password"
                  className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                />
              </div>

              {error && (
                <div className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
                  {error}
                </div>
              )}

              <div className="flex items-center gap-3 pt-1">
                <button
                  type="submit"
                  disabled={submitting || !migrationWindowActive}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Verify & Link Account</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPendingLink(null);
                    setLinkLegacyPassword('');
                    setError(null);
                    setNotice(null);
                  }}
                  className="px-3.5 py-2.5 text-xs font-medium text-[#9BB7D0] hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <>
              <div className="space-y-1">
                <h2 className="font-display text-lg font-semibold text-white">
                  {mode === 'reset'
                    ? 'Account Recovery'
                    : mode === 'register'
                      ? 'Create Workspace Account'
                      : 'Sign In to StreamSplit AI'}
                </h2>
                <p className="text-xs text-[#9BB7D0]">
                  Access your organisation&apos;s contracts, waterfall engine, and verified audit ledger.
                </p>
              </div>

              {/* Primary Identity Provider: Firebase Authentication */}
              {firebaseAvailable && (
                <div className="space-y-2.5 pb-5 border-b border-[#36A8B9]/18">
                  <button
                    type="button"
                    disabled={firebaseLoading}
                    onClick={() => void handleFirebaseGoogleSignIn()}
                    className="w-full inline-flex items-center justify-center gap-2.5 px-4 py-2.5 text-xs rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
                  >
                    {firebaseLoading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Lock className="w-3.5 h-3.5" />
                    )}
                    <span>Continue with Google (Firebase Auth)</span>
                  </button>
                  <p className="text-[11px] text-[#7090AD] leading-relaxed">
                    Production sign-in via Firebase Authentication (project{' '}
                    <span className="font-mono text-[#9BB7D0]">{firebaseStatus?.project_id}</span>).
                    Exchanges verified ID tokens for an HttpOnly server session.
                  </p>
                </div>
              )}

              {legacyLocalAuthAllowed && (
                <>
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-1 p-1 bg-[#071426] border border-[#36A8B9]/20 rounded-lg w-fit">
                      <button
                        type="button"
                        onClick={() => {
                          setMode('login');
                          setError(null);
                          setNotice(null);
                        }}
                        className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          mode === 'login'
                            ? 'bg-[#143352] text-white border border-[#00D9E8]/30'
                            : 'text-[#9BB7D0] hover:text-white'
                        }`}
                      >
                        Local Sign In
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMode('register');
                          setError(null);
                          setNotice(null);
                        }}
                        className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          mode === 'register'
                            ? 'bg-[#143352] text-white border border-[#00D9E8]/30'
                            : 'text-[#9BB7D0] hover:text-white'
                        }`}
                      >
                        Create Workspace
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setMode(mode === 'reset' ? 'login' : 'reset');
                        setError(null);
                        setNotice(null);
                      }}
                      className="text-xs text-[#9BB7D0] hover:text-[#00D9E8] transition-colors cursor-pointer"
                    >
                      {mode === 'reset' ? 'Back to Sign In' : 'Account Recovery'}
                    </button>
                  </div>

                  <form onSubmit={handleSubmit} className="space-y-4">
                    {mode === 'reset' ? (
                      <div className="space-y-3">
                        <p className="text-xs text-[#9BB7D0] leading-relaxed">
                          Enter your work email to initiate password recovery via Firebase Authentication or receive migration instructions.
                        </p>
                        <div className="space-y-1.5">
                          <label
                            htmlFor="reset-email"
                            className="block text-xs font-medium text-[#C8DCEF]"
                          >
                            Work Email
                          </label>
                          <input
                            id="reset-email"
                            type="email"
                            required
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            placeholder="finance@studio.example"
                            className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                          />
                        </div>
                      </div>
                    ) : (
                      <>
                        {mode === 'register' && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div className="space-y-1.5">
                              <label
                                htmlFor="auth-name"
                                className="block text-xs font-medium text-[#C8DCEF]"
                              >
                                Full Name
                              </label>
                              <input
                                id="auth-name"
                                type="text"
                                required
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                placeholder="Alex Rivera"
                                className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                              />
                            </div>
                            <div className="space-y-1.5">
                              <label
                                htmlFor="auth-org"
                                className="block text-xs font-medium text-[#C8DCEF]"
                              >
                                Organisation Name (Optional if invited)
                              </label>
                              <input
                                id="auth-org"
                                type="text"
                                value={orgName}
                                onChange={(e) => setOrgName(e.target.value)}
                                placeholder="Northstar Digital Studio"
                                className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                              />
                            </div>
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div className="space-y-1.5">
                            <label
                              htmlFor="auth-email"
                              className="block text-xs font-medium text-[#C8DCEF]"
                            >
                              Work Email
                            </label>
                            <input
                              id="auth-email"
                              type="email"
                              required
                              value={email}
                              onChange={(e) => setEmail(e.target.value)}
                              placeholder="finance@studio.example"
                              className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                            />
                          </div>

                          <div className="space-y-1.5">
                            <label
                              htmlFor="auth-password"
                              className="block text-xs font-medium text-[#C8DCEF]"
                            >
                              Password {mode === 'register' ? '(min 8 chars)' : ''}
                            </label>
                            <input
                              id="auth-password"
                              type="password"
                              required
                              minLength={mode === 'register' ? 8 : 1}
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                              placeholder="••••••••"
                              className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                            />
                          </div>
                        </div>

                        {mode === 'register' && orgName.trim().length > 0 && (
                          <div className="border-t border-[#36A8B9]/15 pt-4 space-y-3">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                              <div className="space-y-1.5">
                                <label
                                  htmlFor="auth-org-type"
                                  className="block text-xs font-medium text-[#C8DCEF]"
                                >
                                  Organisation Type
                                </label>
                                <select
                                  id="auth-org-type"
                                  value={orgType}
                                  onChange={(e) =>
                                    setOrgType(e.target.value as Organisation['org_type'])
                                  }
                                  className="w-full px-3.5 py-2.5 text-xs rounded-lg ss-input"
                                >
                                  <option value="studio">Studio / Media Label</option>
                                  <option value="production">Production Company</option>
                                  <option value="creator">Creator Business</option>
                                  <option value="agency">SaaS / Licensing Agency</option>
                                </select>
                              </div>

                              <label className="flex items-start gap-2.5 text-xs text-[#C8DCEF] cursor-pointer pt-4">
                                <input
                                  type="checkbox"
                                  checked={useSandbox}
                                  onChange={(e) => setUseSandbox(e.target.checked)}
                                  className="mt-0.5 accent-[#00D9E8]"
                                />
                                <span>
                                  Mark as <strong className="text-white">Pilot Sandbox</strong> workspace
                                </span>
                              </label>
                            </div>

                            {useSandbox && (
                              <label className="flex items-start gap-2.5 text-xs text-[#9BB7D0] cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={seedSandbox}
                                  onChange={(e) => setSeedSandbox(e.target.checked)}
                                  className="mt-0.5 accent-[#00D9E8]"
                                />
                                <span>
                                  Seed isolated Pilot Sandbox with sample contracts and Python Decimal payout period
                                </span>
                              </label>
                            )}
                          </div>
                        )}
                      </>
                    )}

                    {notice && (
                      <div className="p-3 bg-emerald-500/12 border border-emerald-400/30 rounded-lg text-xs text-emerald-200">
                        {notice}
                      </div>
                    )}

                    {error && (
                      <div className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
                        {error}
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={submitting}
                      className={`w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-lg cursor-pointer disabled:opacity-50 ${
                        firebaseAvailable ? 'ss-btn-secondary' : 'ss-btn-primary'
                      }`}
                    >
                      {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>
                        {mode === 'reset'
                          ? 'Request Account Recovery'
                          : mode === 'login'
                            ? 'Sign In (Local Workspace)'
                            : 'Create Local Account & Continue'}
                      </span>
                    </button>
                  </form>
                </>
              )}

              {!legacyLocalAuthAllowed && !firebaseAvailable && (
                <div className="p-3 bg-amber-500/12 border border-amber-500/30 rounded-lg text-xs text-amber-200">
                  Legacy local sign-in is disabled in production. Configure Firebase Authentication to sign in.
                </div>
              )}

              {!legacyLocalAuthAllowed && error && (
                <div className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
                  {error}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
