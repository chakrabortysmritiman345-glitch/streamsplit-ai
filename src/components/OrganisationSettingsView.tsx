import React, { useState } from 'react';
import {
  Building2,
  Clock,
  KeyRound,
  Loader2,
  Shield,
  Trash2,
  UserPlus,
} from 'lucide-react';
import type {
  AuthSecurityStatus,
  OrgMembership,
  OrgRole,
  Organisation,
  ProductActivityEvent,
} from '../types/streamsplit';

interface OrganisationSettingsViewProps {
  memberships: OrgMembership[];
  activeOrg: Organisation | null;
  activeRole: OrgRole;
  members: OrgMembership[];
  pendingInvites: Array<{
    id: string;
    email: string;
    name: string;
    role: OrgRole;
    created_at: string;
  }>;
  orgActivity: ProductActivityEvent[];
  securityStatus: AuthSecurityStatus | null;
  onSwitchOrg: (orgId: string) => void;
  onCreateOrg: (payload: {
    name: string;
    org_type: Organisation['org_type'];
    is_sandbox: boolean;
    seed_sandbox: boolean;
  }) => Promise<void>;
  onAddMember: (payload: { email: string; name: string; role: OrgRole }) => Promise<void>;
  onUpdateMemberRole: (memberId: string, role: OrgRole) => Promise<void>;
  onUpdateMemberStatus: (memberId: string, status: 'ACTIVE' | 'SUSPENDED') => Promise<void>;
  onRemoveMember: (memberId: string) => Promise<void>;
  onSeedSandbox: () => Promise<void>;
  onOpenSettings?: () => void;
}

const ROLE_MATRIX: Array<{ role: OrgRole; scope: string }> = [
  {
    role: 'ADMIN',
    scope:
      'Full organisation control: manage members/roles/status, compile contracts, approve/reject, calculate payouts, confirm settlements, audit webhooks, export reports.',
  },
  {
    role: 'FINANCE',
    scope:
      'Upload/compile contracts, run Python Decimal payout calculations, confirm external settlement references, audit webhooks, export CSV/PDF statements.',
  },
  {
    role: 'REVIEWER',
    scope:
      'Inspect compiled Waterfall Rules Graphs, resolve ambiguities, approve & lock rules_hash, or reject contracts with reasons.',
  },
  {
    role: 'READ_ONLY',
    scope:
      'Read-only access to overview, contract versions/diffs, financial reports, and CSV/PDF statement downloads.',
  },
];

export const OrganisationSettingsView: React.FC<OrganisationSettingsViewProps> = ({
  memberships,
  activeOrg,
  activeRole,
  members,
  pendingInvites,
  orgActivity,
  securityStatus,
  onSwitchOrg,
  onCreateOrg,
  onAddMember,
  onUpdateMemberRole,
  onUpdateMemberStatus,
  onRemoveMember,
  onSeedSandbox,
  onOpenSettings,
}) => {
  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgType, setNewOrgType] = useState<Organisation['org_type']>('studio');
  const [newOrgSandbox, setNewOrgSandbox] = useState(false);
  const [newOrgSeed, setNewOrgSeed] = useState(true);
  const [creatingOrg, setCreatingOrg] = useState(false);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<OrgRole>('FINANCE');
  const [inviting, setInviting] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isAdmin = activeRole === 'ADMIN';

  const handleCreateOrgSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingOrg(true);
    setError(null);
    setNotice(null);
    try {
      await onCreateOrg({
        name: newOrgName,
        org_type: newOrgType,
        is_sandbox: newOrgSandbox,
        seed_sandbox: newOrgSandbox && newOrgSeed,
      });
      setNewOrgName('');
      setNotice('Organisation created and activated.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCreatingOrg(false);
    }
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviting(true);
    setError(null);
    setNotice(null);
    try {
      await onAddMember({ email: inviteEmail, name: inviteName, role: inviteRole });
      setInviteEmail('');
      setInviteName('');
      setNotice('Member / invitation recorded.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setInviting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-bold tracking-tight text-white">
            Organisation & Team Access
          </h1>
          <p className="text-xs text-[#9BB7D0]">
            Manage isolated tenant workspaces, member roles, invitations, and organisation-wide activity.
          </p>
        </div>
        {onOpenSettings && (
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5 text-[#00D9E8]" />
            <span>Account Security & Sessions</span>
          </button>
        )}
      </div>

      {notice && (
        <div className="p-3.5 bg-emerald-500/12 border border-emerald-400/30 rounded-xl text-xs text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div className="p-3.5 bg-rose-500/12 border border-rose-500/30 rounded-xl text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Active Organisation Switcher & Create Organisation */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <section className="xl:col-span-6 ss-surface rounded-xl p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-white">Your Organisations</h2>
              <p className="text-xs text-[#7090AD] mt-0.5">
                Switch active tenant workspace. Contracts, calculations, and reports are isolated per organisation.
              </p>
            </div>
            <Building2 className="w-4 h-4 text-[#00D9E8] shrink-0" />
          </div>

          <div className="divide-y divide-[#36A8B9]/12 border-t border-[#36A8B9]/15">
            {memberships.length === 0 ? (
              <div className="py-6 text-xs text-[#7090AD]">
                No organisation memberships found. Create a new organisation on the right to get started.
              </div>
            ) : (
              memberships.map((m) => {
                const isActive = m.org_id === activeOrg?.id;
                const suspended = (m.membership_status || 'ACTIVE') === 'SUSPENDED';
                return (
                  <div
                    key={m.id}
                    className="py-3.5 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-white truncate">
                        {m.org_name || m.org_id}
                        {m.is_sandbox ? ' · Pilot Sandbox' : ''}
                        {suspended ? ' · SUSPENDED' : ''}
                      </div>
                      <div className="font-mono text-[#7090AD] mt-0.5">
                        Role: <span className="text-[#C8DCEF]">{m.role}</span> · Type:{' '}
                        {m.org_type || 'studio'}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={isActive || suspended}
                      onClick={() => onSwitchOrg(m.org_id)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 transition-colors ${
                        isActive
                          ? 'bg-[#00D9E8]/14 text-[#00D9E8] border border-[#00D9E8]/35'
                          : suspended
                            ? 'bg-[#071426] text-[#5D7B97] border border-[#36A8B9]/15 cursor-not-allowed'
                            : 'ss-btn-secondary cursor-pointer'
                      }`}
                    >
                      {isActive ? 'Active Workspace' : suspended ? 'Suspended' : 'Switch'}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {activeOrg?.is_sandbox && isAdmin && (
            <div className="pt-3.5 border-t border-[#36A8B9]/15 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span className="text-xs text-[#9BB7D0]">
                Populate additional sandbox agreements & verified calculations in this isolated org:
              </span>
              <button
                type="button"
                disabled={seeding}
                onClick={async () => {
                  setSeeding(true);
                  setError(null);
                  try {
                    await onSeedSandbox();
                    setNotice('Pilot Sandbox contracts & Python Decimal calculation added.');
                  } catch (err) {
                    setError((err as Error).message);
                  } finally {
                    setSeeding(false);
                  }
                }}
                className="px-3.5 py-2 text-xs font-semibold text-amber-200 bg-amber-500/15 border border-amber-400/35 hover:bg-amber-500/25 rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {seeding ? 'Seeding...' : 'Seed Pilot Sandbox Data'}
              </button>
            </div>
          )}
        </section>

        <section className="xl:col-span-6 ss-surface rounded-xl p-5 sm:p-6 space-y-4">
          <div>
            <h2 className="font-display text-sm font-semibold text-white">
              Create New Organisation
            </h2>
            <p className="text-xs text-[#7090AD] mt-0.5">
              Provision a dedicated production or sandbox tenant workspace.
            </p>
          </div>
          <form onSubmit={handleCreateOrgSubmit} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#C8DCEF]">
                  Organisation Name
                </label>
                <input
                  type="text"
                  required
                  value={newOrgName}
                  onChange={(e) => setNewOrgName(e.target.value)}
                  placeholder="Solstice Production Co"
                  className="w-full px-3 py-2 text-xs rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#C8DCEF]">Type</label>
                <select
                  value={newOrgType}
                  onChange={(e) => setNewOrgType(e.target.value as Organisation['org_type'])}
                  className="w-full px-3 py-2 text-xs rounded-lg ss-input"
                >
                  <option value="studio">Studio</option>
                  <option value="production">Production Company</option>
                  <option value="creator">Creator</option>
                  <option value="agency">Agency / SaaS</option>
                </select>
              </div>
            </div>

            <div className="space-y-2 pt-1">
              <label className="flex items-center gap-2.5 text-xs text-[#C8DCEF] cursor-pointer">
                <input
                  type="checkbox"
                  checked={newOrgSandbox}
                  onChange={(e) => setNewOrgSandbox(e.target.checked)}
                  className="accent-[#00D9E8]"
                />
                <span>Create as isolated Pilot Sandbox workspace</span>
              </label>

              {newOrgSandbox && (
                <label className="flex items-center gap-2.5 text-xs text-[#9BB7D0] cursor-pointer pl-5">
                  <input
                    type="checkbox"
                    checked={newOrgSeed}
                    onChange={(e) => setNewOrgSeed(e.target.checked)}
                    className="accent-[#00D9E8]"
                  />
                  <span>Pre-populate with realistic sample contracts & Python calculations</span>
                </label>
              )}
            </div>

            <button
              type="submit"
              disabled={creatingOrg}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
            >
              {creatingOrg && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Create Organisation</span>
            </button>
          </form>
        </section>
      </div>

      {/* Team Members & Invitations */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-sm font-semibold text-white">
              Team Access & Members {activeOrg ? `— ${activeOrg.name}` : ''}
            </h2>
            <p className="text-xs text-[#9BB7D0] mt-0.5">
              Your Role: <span className="font-mono font-semibold text-[#00D9E8]">{activeRole}</span>
              {' · '}Backend API endpoints strictly enforce these permissions and suspended member blocks.
            </p>
          </div>
          <Shield className="w-4 h-4 text-[#00D9E8] shrink-0" />
        </div>

        {isAdmin && activeOrg && (
          <form
            onSubmit={handleInviteSubmit}
            className="grid grid-cols-1 md:grid-cols-12 gap-3.5 pt-4 border-t border-[#36A8B9]/15 items-end"
          >
            <div className="md:col-span-4 space-y-1.5">
              <label className="block text-xs font-medium text-[#C8DCEF]">Member Email</label>
              <input
                type="email"
                required
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="reviewer@studio.example"
                className="w-full px-3 py-2 text-xs rounded-lg ss-input"
              />
            </div>
            <div className="md:col-span-3 space-y-1.5">
              <label className="block text-xs font-medium text-[#C8DCEF]">
                Name (for pending invite)
              </label>
              <input
                type="text"
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                placeholder="Jordan Lee"
                className="w-full px-3 py-2 text-xs rounded-lg ss-input"
              />
            </div>
            <div className="md:col-span-3 space-y-1.5">
              <label className="block text-xs font-medium text-[#C8DCEF]">Role</label>
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as OrgRole)}
                className="w-full px-3 py-2 text-xs rounded-lg ss-input"
              >
                <option value="ADMIN">ADMIN</option>
                <option value="FINANCE">FINANCE</option>
                <option value="REVIEWER">REVIEWER</option>
                <option value="READ_ONLY">READ_ONLY</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <button
                type="submit"
                disabled={inviting}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Add / Invite</span>
              </button>
            </div>
          </form>
        )}

        <div className="overflow-x-auto border-t border-[#36A8B9]/15 pt-2">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#7090AD] font-medium">
                <th className="py-2.5 px-4">Member</th>
                <th className="py-2.5 px-4">Email</th>
                <th className="py-2.5 px-4">Role</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4">Joined</th>
                {isAdmin && <th className="py-2.5 px-4 text-right">Manage</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#36A8B9]/12">
              {members.map((m) => {
                const memStatus = m.membership_status || 'ACTIVE';
                const isSelf = securityStatus?.user.id === m.user_id;
                return (
                  <tr key={m.id} className="hover:bg-[#143352]/40 transition-colors">
                    <td className="py-3 px-4 font-medium text-white">{m.user_name}</td>
                    <td className="py-3 px-4 font-mono text-[#9BB7D0]">{m.user_email}</td>
                    <td className="py-3 px-4">
                      {isAdmin ? (
                        <select
                          value={m.role}
                          onChange={(e) => {
                            setError(null);
                            void onUpdateMemberRole(m.id, e.target.value as OrgRole).catch((err) =>
                              setError((err as Error).message)
                            );
                          }}
                          className="px-2.5 py-1 text-xs font-mono rounded-md ss-input"
                        >
                          <option value="ADMIN">ADMIN</option>
                          <option value="FINANCE">FINANCE</option>
                          <option value="REVIEWER">REVIEWER</option>
                          <option value="READ_ONLY">READ_ONLY</option>
                        </select>
                      ) : (
                        <span className="font-mono font-semibold text-[#C8DCEF]">{m.role}</span>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono">
                      <span
                        className={
                          memStatus === 'SUSPENDED'
                            ? 'text-rose-400 font-semibold'
                            : 'text-emerald-400'
                        }
                      >
                        {memStatus}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-[#7090AD] tabular-nums">
                      {new Date(m.joined_at).toLocaleDateString()}
                    </td>
                    {isAdmin && (
                      <td className="py-3 px-4 text-right space-x-3 whitespace-nowrap">
                        {!isSelf && (
                          <button
                            type="button"
                            onClick={() => {
                              setError(null);
                              const nextStatus = memStatus === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED';
                              void onUpdateMemberStatus(m.id, nextStatus)
                                .then(() =>
                                  setNotice(
                                    `${m.user_email} ${nextStatus === 'SUSPENDED' ? 'suspended' : 'reactivated'}.`
                                  )
                                )
                                .catch((err) => setError((err as Error).message));
                            }}
                            className="inline-flex items-center gap-1 text-xs text-[#9BB7D0] hover:text-white underline cursor-pointer"
                          >
                            {memStatus === 'SUSPENDED' ? 'Reactivate' : 'Suspend'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setError(null);
                            void onRemoveMember(m.id).catch((err) =>
                              setError((err as Error).message)
                            );
                          }}
                          className="inline-flex items-center gap-1 text-xs text-rose-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Remove</span>
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
              {pendingInvites.map((inv) => (
                <tr key={inv.id} className="bg-[#071426]/40">
                  <td className="py-3 px-4 text-[#9BB7D0]">{inv.name} (Pending Registration)</td>
                  <td className="py-3 px-4 font-mono text-[#7090AD]">{inv.email}</td>
                  <td className="py-3 px-4 font-mono text-amber-300">{inv.role} (Invited)</td>
                  <td className="py-3 px-4 font-mono text-[#7090AD]">INVITED</td>
                  <td className="py-3 px-4 font-mono text-[#7090AD] tabular-nums">
                    {new Date(inv.created_at).toLocaleDateString()}
                  </td>
                  {isAdmin && <td className="py-3 px-4 text-right text-[#7090AD]">Pending</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* RBAC Matrix & Organisation Activity Timeline */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <section className="xl:col-span-5 ss-surface rounded-xl p-5 sm:p-6 space-y-3">
          <h3 className="font-display text-sm font-semibold text-white">
            Backend RBAC Permissions Matrix
          </h3>
          <div className="divide-y divide-[#36A8B9]/12 text-xs">
            {ROLE_MATRIX.map((r) => (
              <div key={r.role} className="py-3 flex flex-col gap-1">
                <span className="font-mono font-semibold text-[#00D9E8]">{r.role}</span>
                <span className="text-[#9BB7D0] leading-relaxed">{r.scope}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="xl:col-span-7 ss-surface rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#36A8B9]/15 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-[#00D9E8]" />
              <h3 className="font-display text-sm font-semibold text-white">
                Organisation Activity History ({orgActivity.length})
              </h3>
            </div>
          </div>

          {orgActivity.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#7090AD]">
              No organisation activity recorded yet.
            </div>
          ) : (
            <ul className="divide-y divide-[#36A8B9]/12 text-xs max-h-[420px] overflow-y-auto">
              {orgActivity.slice(0, 25).map((evt) => {
                const isApproval = evt.event_type.includes('APPROVED');
                const isReject =
                  evt.event_type.includes('REJECTED') || evt.event_type.includes('FAILED');
                return (
                  <li
                    key={evt.id}
                    className="px-5 py-3 flex items-start justify-between gap-4 hover:bg-[#143352]/40 transition-colors"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`font-mono text-[11px] font-semibold ${
                            isApproval
                              ? 'text-emerald-400'
                              : isReject
                                ? 'text-rose-400'
                                : 'text-[#00D9E8]'
                          }`}
                        >
                          {evt.event_type.replace(/_/g, ' ')}
                        </span>
                        {evt.contract_code && (
                          <>
                            <span className="text-[#7090AD]" aria-hidden="true">·</span>
                            <span className="font-mono text-[#C8DCEF]">{evt.contract_code}</span>
                          </>
                        )}
                      </div>
                      <p className="text-[#E2EEF8]">{evt.summary}</p>
                      <div className="font-mono text-[11px] text-[#7090AD]">
                        {evt.actor_email} · {evt.actor_role}
                      </div>
                    </div>
                    <span className="font-mono text-[11px] text-[#7090AD] whitespace-nowrap shrink-0 tabular-nums">
                      {new Date(evt.timestamp).toLocaleString()}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};
