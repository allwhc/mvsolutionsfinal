import { useState, useEffect } from "react";
import { httpsCallable } from "firebase/functions";
import { getAllUsers, updateUserDoc, getUserSubscriptions, getAllPlans, getAllOrgs, removeSubscriber, addOrgMember, createOrg, removeOrgMember, updateOrgMemberRole, getOrgMembersMap, backfillOrgMemberNames, getOrgDevices } from "../../firebase/db";
import { createUserAsSuperAdmin } from "../../firebase/auth";
import { functions } from "../../firebase/config";
import { useAuth } from "../../context/AuthContext";

const ROLES = ["individual", "orgAdmin", "orgMember", "superadmin"];

function getEffectiveStatus(u, orgsMap) {
  if (u.isActive === false) return { active: false, reason: "Manually deactivated" };
  if (u.orgId && orgsMap[u.orgId]?.isActive === false) return { active: false, reason: "Org deactivated" };
  // Individual subscription expired
  if (u.subscriptionEnd) {
    const daysLeft = Math.ceil((new Date(u.subscriptionEnd) - new Date()) / (1000 * 60 * 60 * 24));
    if (daysLeft <= 0) return { active: false, reason: "Subscription expired" };
  }
  // Org subscription expired
  if (u.orgId && orgsMap[u.orgId]?.subscriptionEnd) {
    const org = orgsMap[u.orgId];
    const daysLeft = Math.ceil((new Date(org.subscriptionEnd) - new Date()) / (1000 * 60 * 60 * 24));
    if (daysLeft <= 0) return { active: false, reason: "Org subscription expired" };
  }
  return { active: true, reason: null };
}

export default function AdminUsers() {
  const { user: currentUser } = useAuth();
  const [users, setUsers] = useState([]);
  const [plans, setPlans] = useState([]);
  const [orgsMap, setOrgsMap] = useState({});
  const [orgMembersMap, setOrgMembersMap] = useState({}); // orgId -> [{uid, role, status}]
  const [deviceCounts, setDeviceCounts] = useState({});   // uid -> personal subs count
  const [orgDeviceCounts, setOrgDeviceCounts] = useState({}); // orgId -> org devices count
  const [loading, setLoading] = useState(true);
  // Which org cards are expanded. Collapsed by default per the design —
  // super-admin usually wants an at-a-glance count, not all the names.
  const [expandedOrgs, setExpandedOrgs] = useState({}); // orgId -> bool
  // Which user cards are expanded in place (showing full controls).
  const [expandedUsers, setExpandedUsers] = useState({}); // uid -> bool

  // One-click backfill for legacy orgMembers rows that were written
  // without displayName/email — those show up as "Unknown" on the Org
  // Members page because that page can't read /users/<uid> for others.
  // Super-admin runs this once; writes are idempotent so safe to re-run.
  const [backfilling, setBackfilling] = useState(false);
  const [backfillResult, setBackfillResult] = useState(null);
  const [selectedUser, setSelectedUser] = useState(null);
  const [userSubs, setUserSubs] = useState([]);
  const [loadingSubs, setLoadingSubs] = useState(false);
  // Delete-confirm modal state. Requires the admin to type the target
  // user's email exactly, matching GitHub's destructive-action pattern.
  // Rare high-consequence action → cheap confirmation friction is fine.
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  // Org-picker state for promoting a user to orgAdmin / orgMember. When
  // the admin selects one of those roles in the dropdown, we open this
  // modal to force a choice of WHICH org — otherwise the user ends up
  // with a role but no orgId (broken state that causes /org page to hang).
  const [rolePickTarget, setRolePickTarget] = useState(null);   // user being edited
  const [rolePickNewRole, setRolePickNewRole] = useState("");   // orgAdmin | orgMember
  const [rolePickOrgId, setRolePickOrgId] = useState("");       // existing orgId picked
  const [rolePickNewOrgName, setRolePickNewOrgName] = useState(""); // if creating fresh
  const [rolePickSaving, setRolePickSaving] = useState(false);
  const [rolePickError, setRolePickError] = useState("");

  // Create-user modal state. Super-admin spins up any role (individual /
  // orgAdmin / orgMember / superadmin). When an org-scoped role is
  // picked, an org dropdown appears (existing orgs only; no inline
  // create-new per design decision). On submit → confirm dialog with
  // summary → actual create. Uses secondary-app pattern in
  // createUserAsSuperAdmin so the super-admin stays signed in.
  const [showCreate,       setShowCreate]       = useState(false);
  const [newName,          setNewName]          = useState("");
  const [newEmail,         setNewEmail]         = useState("");
  const [newPassword,      setNewPassword]      = useState("");
  const [newShowPassword,  setNewShowPassword]  = useState(false);
  const [newRole,          setNewRole]          = useState("individual");
  const [newOrgId,         setNewOrgId]         = useState("");
  const [newCreating,      setNewCreating]      = useState(false);
  const [newError,         setNewError]         = useState("");
  const [newConfirm,       setNewConfirm]       = useState(false); // shows summary dialog

  async function load() {
    const [u, p, orgs] = await Promise.all([getAllUsers(), getAllPlans(), getAllOrgs()]);
    const oMap = {};
    orgs.forEach((o) => { oMap[o.orgId] = o; });
    setOrgsMap(oMap);
    setUsers(u);
    setPlans(p);

    // Load membership records for every org in one parallel pass. Lets
    // us classify each user as org-Admin / org-Member / Pending without
    // extra reads per expand. 5-6 orgs → 5-6 Firestore calls, negligible.
    const orgIds = orgs.map((o) => o.orgId);
    const memMap = await getOrgMembersMap(orgIds);
    setOrgMembersMap(memMap);

    // Load device count for every org. Members-of-org see the org's
    // shared device list (not personal subs), so the per-member count
    // below would always be 0 for them. Showing the shared count on
    // the org header matches what Dashboard actually renders for them.
    const orgDevEntries = await Promise.all(
      orgs.map(async (o) => {
        try { return [o.orgId, (await getOrgDevices(o.orgId)).length]; }
        catch { return [o.orgId, 0]; }
      })
    );
    const oDevCounts = {};
    orgDevEntries.forEach(([id, n]) => { oDevCounts[id] = n; });
    setOrgDeviceCounts(oDevCounts);

    // Load device counts for all users
    const counts = {};
    await Promise.all(u.map(async (user) => {
      try {
        const subs = await getUserSubscriptions(user.uid);
        counts[user.uid] = subs.length;
      } catch { counts[user.uid] = 0; }
    }));
    setDeviceCounts(counts);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function handleRoleChange(user, newRole) {
    // Promoting to an org role requires picking WHICH org — otherwise
    // the user ends up with role='orgAdmin' but orgId=null, which
    // breaks the /org page. Route through the picker modal instead of
    // saving a broken state.
    if ((newRole === "orgAdmin" || newRole === "orgMember") && !user.orgId) {
      setRolePickTarget(user);
      setRolePickNewRole(newRole);
      setRolePickOrgId("");
      setRolePickNewOrgName("");
      setRolePickError("");
      return;
    }
    // Downgrading FROM an org role back to individual/superadmin — clear
    // the org attachment so nav + rules behave consistently.
    if ((newRole === "individual" || newRole === "superadmin") && user.orgId) {
      const oldOrgId = user.orgId;
      await updateUserDoc(user.uid, { role: newRole, orgId: null, orgName: null });
      try { await removeOrgMember(oldOrgId, user.uid); } catch { /* no-op */ }
      await load();
      return;
    }
    // Same-family transitions (orgAdmin ↔ orgMember with existing orgId,
    // or individual ↔ superadmin). For org-role flips we must also
    // sync the membership record — otherwise the Members list and the
    // Organisation tab gate drift (the exact bug that let a "promoted"
    // admin keep getting redirected to /dashboard).
    if ((newRole === "orgAdmin" || newRole === "orgMember") && user.orgId) {
      const membershipRole = newRole === "orgAdmin" ? "admin" : "viewer";
      try {
        await updateOrgMemberRole(user.orgId, user.uid, membershipRole, newRole);
      } catch {
        // Fall back to user-doc-only write if the member record doesn't
        // exist yet (shouldn't happen for a user with orgId set, but safe).
        await updateUserDoc(user.uid, { role: newRole });
      }
    } else {
      await updateUserDoc(user.uid, { role: newRole });
    }
    await load();
  }

  async function confirmRolePick() {
    if (!rolePickTarget) return;
    let orgId = rolePickOrgId;
    let orgName = "";

    // Two modes: attach to existing org OR create a new one.
    if (orgId === "__new__") {
      const name = rolePickNewOrgName.trim();
      if (!name) { setRolePickError("Enter a name for the new organisation."); return; }
      orgId = name.toLowerCase().replace(/[^a-z0-9]/g, "_");
      if (!orgId) { setRolePickError("Organisation name must contain letters or numbers."); return; }
      if (orgsMap[orgId]) { setRolePickError("An organisation with that name already exists — pick it from the list instead."); return; }
      orgName = name;
    } else if (orgId) {
      orgName = orgsMap[orgId]?.name || orgId;
    } else {
      setRolePickError("Please pick an organisation.");
      return;
    }

    setRolePickSaving(true);
    setRolePickError("");
    try {
      // Create org first if new — must exist before addOrgMember reads its rules.
      if (rolePickOrgId === "__new__") {
        await createOrg(orgId, {
          name: orgName,
          address: "",
          contactEmail: rolePickTarget.email || "",
          contactPhone: "",
          createdBy: rolePickTarget.uid,
        });
      }
      // Update user first so isOrgAdmin(orgId) checks pass on subsequent writes.
      await updateUserDoc(rolePickTarget.uid, {
        role: rolePickNewRole,
        orgId,
        orgName,
      });
      // Add to org member list (harmless if already there). Denormalise
      // displayName + email so the Org Members page renders the row
      // correctly — that page can't read /users/<uid> for other members
      // due to Firestore rules, so it depends entirely on these fields.
      try {
        await addOrgMember(orgId, rolePickTarget.uid, {
          role: rolePickNewRole === "orgAdmin" ? "admin" : "member",
          status: "active",
          addedBy: rolePickTarget.uid,
          displayName: rolePickTarget.displayName || "",
          email: rolePickTarget.email || "",
        });
      } catch { /* no-op if already a member */ }
      setRolePickTarget(null);
      await load();
    } catch (err) {
      setRolePickError(err.message || "Failed to save. Try again.");
    } finally {
      setRolePickSaving(false);
    }
  }

  async function handleToggleActive(uid, currentActive) {
    const isActive = currentActive !== false; // default true if field doesn't exist
    await updateUserDoc(uid, {
      isActive: !isActive,
      ...(isActive ? { deactivatedAt: new Date() } : { deactivatedAt: null }),
    });
    await load();
  }

  async function handlePlanChange(uid, planId) {
    await updateUserDoc(uid, { planId });
    await load();
  }

  async function handleSetSubscriptionEnd(uid, date) {
    await updateUserDoc(uid, {
      subscriptionEnd: date || null,
      autoDeactivate: !!date,
    });
    await load();
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    if (deleteConfirmText.trim().toLowerCase() !== (deleteTarget.email || "").toLowerCase()) {
      setDeleteError("Email doesn't match. Type exactly what's shown.");
      return;
    }
    setDeleting(true);
    setDeleteError("");
    try {
      const call = httpsCallable(functions, "adminDeleteUser");
      await call({ uid: deleteTarget.uid });
      setDeleteTarget(null);
      setDeleteConfirmText("");
      await load();
    } catch (err) {
      setDeleteError(err.message || "Delete failed. Try again.");
    } finally {
      setDeleting(false);
    }
  }

  // Reset all create-user modal fields.
  function resetCreateForm() {
    setNewName(""); setNewEmail(""); setNewPassword(""); setNewShowPassword(false);
    setNewRole("individual"); setNewOrgId(""); setNewError(""); setNewConfirm(false);
  }

  // Super-admin override: no 10-member cap check here. If the resulting
  // org crosses 10 active members it's allowed. Also writes a complete
  // orgMembers record (displayName + email + status + role + addedBy +
  // addedAt) so the member list renders correctly from the start — no
  // "Unknown" ghosts.
  async function handleCreateUser() {
    const email = newEmail.trim();
    const name  = newName.trim();
    const pwd   = newPassword;
    const needsOrg = (newRole === "orgAdmin" || newRole === "orgMember");
    if (!email || !name || !pwd) { setNewError("Name, email and password are required."); return; }
    if (pwd.length < 6)          { setNewError("Password must be at least 6 characters.");  return; }
    if (needsOrg && !newOrgId)   { setNewError("Pick an organisation for this role.");     return; }

    setNewCreating(true); setNewError("");
    try {
      const orgName = newOrgId ? (orgsMap[newOrgId]?.name || "") : null;
      const uid = await createUserAsSuperAdmin({
        email, password: pwd, displayName: name,
        role: newRole,
        orgId:   needsOrg ? newOrgId : null,
        orgName: needsOrg ? orgName  : null,
      });
      // Org-scoped roles also need a membership record so they show up
      // in the Org Members list. Super-admin bypasses the 10-cap.
      if (needsOrg) {
        await addOrgMember(newOrgId, uid, {
          role:        newRole === "orgAdmin" ? "admin" : "viewer",
          status:      "active",
          addedBy:     currentUser.uid,
          displayName: name,
          email,
        });
      }
      resetCreateForm();
      setShowCreate(false);
      await load();
    } catch (e) {
      const msg = e?.code === "auth/email-already-in-use"
        ? "That email is already registered — can't create a second account with the same email."
        : (e?.message || "Create user failed.");
      setNewError(msg);
    } finally {
      setNewCreating(false);
    }
  }

  async function viewSubscriptions(user) {
    setSelectedUser(user);
    setLoadingSubs(true);
    const subs = await getUserSubscriptions(user.uid);
    setUserSubs(subs);
    setLoadingSubs(false);
  }

  async function handleBackfillNames() {
    setBackfilling(true);
    setBackfillResult(null);
    try {
      const usersByUid = {};
      users.forEach((u) => { usersByUid[u.uid] = u; });
      const orgIds = Object.keys(orgsMap);
      const result = await backfillOrgMemberNames(orgIds, usersByUid);
      setBackfillResult(result);
      if (result.patched > 0) await load(); // refresh memberships to reflect patched names
    } catch (e) {
      setBackfillResult({ error: e.message || "Backfill failed" });
    } finally {
      setBackfilling(false);
    }
  }

  if (loading) {
    return <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div></div>;
  }

  const orgsList = Object.values(orgsMap).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  const needsOrgForNewRole = (newRole === "orgAdmin" || newRole === "orgMember");

  // ─── Group users for the new per-org layout ─────────────────────────
  // A user belongs to an org if their user doc has orgId set. Within an
  // org they're sub-grouped by MEMBERSHIP role (admin/viewer/pending),
  // NOT by user-doc role — the Members page writes membership, and the
  // membership record is what the Org Members list reads. Super-admin
  // seeing the same groupings keeps everyone's mental model aligned.
  const usersByUid = {};
  users.forEach((u) => { usersByUid[u.uid] = u; });

  const indivUsers = users
    .filter((u) => u.role === "individual")
    .sort((a, b) => (a.displayName || a.email || "").localeCompare(b.displayName || b.email || ""));

  const superAdmins = users
    .filter((u) => u.role === "superadmin")
    .sort((a, b) => (a.displayName || a.email || "").localeCompare(b.displayName || b.email || ""));

  // Build per-org buckets from the membership records. Attach the full
  // user doc so each UserCard has everything it needs.
  const orgsBuckets = orgsList.map((o) => {
    const members = orgMembersMap[o.orgId] || [];
    const admins  = [];
    const regular = [];
    const pending = [];
    members.forEach((m) => {
      const u = usersByUid[m.uid];
      if (!u) return; // stale membership (user deleted) — skip
      const row = { user: u, membership: m };
      if ((m.status || "active") === "pending") pending.push(row);
      else if (m.role === "admin") admins.push(row);
      else regular.push(row);
    });
    const sortFn = (a, b) =>
      (a.user.displayName || a.user.email || "").localeCompare(b.user.displayName || b.user.email || "");
    admins.sort(sortFn); regular.sort(sortFn); pending.sort(sortFn);
    return { org: o, admins, regular, pending };
  });

  // Users with role orgAdmin/orgMember but no matching membership record
  // (data drift). Surface them at the bottom of their org as "unlinked"
  // so super-admin can see + fix. Not shown as a separate section — it's
  // an error state, not a workflow.
  const linkedUids = new Set();
  orgsBuckets.forEach((b) => {
    b.admins.forEach((r) => linkedUids.add(r.user.uid));
    b.regular.forEach((r) => linkedUids.add(r.user.uid));
    b.pending.forEach((r) => linkedUids.add(r.user.uid));
  });
  const orphans = users.filter((u) =>
    (u.role === "orgAdmin" || u.role === "orgMember") &&
    u.orgId && !linkedUids.has(u.uid)
  );

  function toggleOrg(orgId) {
    setExpandedOrgs((prev) => ({ ...prev, [orgId]: !prev[orgId] }));
  }
  function toggleUser(uid) {
    setExpandedUsers((prev) => ({ ...prev, [uid]: !prev[uid] }));
  }

  // One-line summary row for each user — click to expand full controls.
  // Compact so many fit in one view, no horizontal cramping inside org
  // sub-groups.
  function UserRow({ u, membershipRole }) {
    const status = getEffectiveStatus(u, orgsMap);
    const isActive = status.active;
    const devCount = deviceCounts[u.uid] || 0;
    // Org members see devices via the shared org list, not personal
    // subscriptions — so the personal-sub count is misleading for them.
    // Only show the count chip when it's genuinely meaningful (individual
    // or super-admin). Org members get a dash instead; the org header
    // already shows the shared device count.
    const showDevCount = !(u.role === "orgAdmin" || u.role === "orgMember");
    const expanded = !!expandedUsers[u.uid];
    return (
      <div className={`rounded-lg border ${isActive ? "border-gray-200 bg-white" : "border-red-200 bg-red-50"}`}>
        <button
          type="button"
          onClick={() => toggleUser(u.uid)}
          className="w-full flex items-center gap-3 p-3 text-left hover:bg-gray-50 rounded-lg"
        >
          <svg className={`w-4 h-4 text-gray-400 transition-transform ${expanded ? "rotate-90" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-sm text-gray-900 truncate">{u.displayName || "—"}</span>
              {membershipRole && (
                <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                  membershipRole === "admin" ? "bg-blue-100 text-blue-700" :
                  membershipRole === "pending" ? "bg-amber-100 text-amber-700" :
                  "bg-gray-100 text-gray-600"
                }`}>{membershipRole}</span>
              )}
              {!isActive && <span className="text-[10px] bg-red-100 text-red-600 px-1.5 py-0.5 rounded-full">{status.reason}</span>}
            </div>
            <p className="text-xs text-gray-500 truncate">{u.email}</p>
          </div>
          <div className="text-xs text-gray-400 shrink-0">
            {showDevCount ? `${devCount} dev${devCount === 1 ? "" : "s"}` : "—"}
          </div>
        </button>

        {expanded && (
          <div className="px-3 pb-3 border-t border-gray-100 pt-3 space-y-3">
            {/* Role + Plan */}
            <div className="flex flex-wrap gap-2 items-center">
              <label className="text-xs text-gray-500">Role</label>
              <select
                value={u.role}
                onChange={(e) => handleRoleChange(u, e.target.value)}
                className="text-xs border border-gray-200 rounded px-2 py-1 focus:outline-none"
              >
                {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>

              <label className="text-xs text-gray-500 ml-2">Plan</label>
              <select
                value={u.planId || "basic"}
                onChange={(e) => handlePlanChange(u.uid, e.target.value)}
                className="text-xs border border-gray-200 rounded px-2 py-1 focus:outline-none"
              >
                <option value="basic">Basic</option>
                {plans.map((p) => <option key={p.planId} value={p.planId}>{p.name}</option>)}
              </select>
            </div>

            {/* Subscription + status */}
            <div className="flex flex-wrap gap-2 items-center">
              <label className="text-xs text-gray-500">Expires</label>
              <input
                type="date"
                value={u.subscriptionEnd || ""}
                onChange={(e) => handleSetSubscriptionEnd(u.uid, e.target.value)}
                className="px-2 py-1 border border-gray-200 rounded text-xs focus:outline-none"
              />
            </div>

            {/* Actions */}
            <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-100">
              <button
                onClick={() => viewSubscriptions(u)}
                className="px-3 py-1 bg-blue-50 text-blue-600 rounded text-xs hover:bg-blue-100"
              >
                View Devices
              </button>
              <button
                onClick={() => handleToggleActive(u.uid, u.isActive)}
                className={`px-3 py-1 rounded text-xs ${
                  u.isActive !== false
                    ? "bg-red-50 text-red-600 hover:bg-red-100"
                    : "bg-green-50 text-green-600 hover:bg-green-100"
                }`}
              >
                {u.isActive !== false ? "Deactivate" : "Reactivate"}
              </button>
              {u.uid !== currentUser?.uid && u.role !== "superadmin" && (
                <button
                  onClick={() => { setDeleteTarget(u); setDeleteConfirmText(""); setDeleteError(""); }}
                  className="px-3 py-1 rounded text-xs bg-red-600 text-white hover:bg-red-700"
                  title="Permanently delete this user and all their data"
                >
                  Delete
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-2xl font-bold text-gray-900">Users ({users.length})</h1>
        <div className="flex items-center gap-2">
          <button
            onClick={handleBackfillNames}
            disabled={backfilling}
            className="bg-slate-100 text-slate-700 px-3 py-2 rounded-lg text-xs font-medium hover:bg-slate-200 disabled:opacity-50"
            title="Patch legacy orgMembers rows that have no displayName/email (shows as 'Unknown')"
          >
            {backfilling ? "Backfilling…" : "Fix Unknown names"}
          </button>
          <button
            onClick={() => { resetCreateForm(); setShowCreate(true); }}
            className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700"
          >
            + Create User
          </button>
        </div>
      </div>
      {backfillResult && (
        <div className={`mb-4 text-xs px-3 py-2 rounded-lg border ${
          backfillResult.error
            ? "bg-red-50 border-red-200 text-red-700"
            : backfillResult.patched > 0
              ? "bg-green-50 border-green-200 text-green-800"
              : "bg-gray-50 border-gray-200 text-gray-600"
        }`}>
          {backfillResult.error
            ? `Backfill failed: ${backfillResult.error}`
            : backfillResult.patched > 0
              ? `Patched ${backfillResult.patched} member record${backfillResult.patched === 1 ? "" : "s"} (scanned ${backfillResult.scanned}, skipped ${backfillResult.skipped}${backfillResult.missingUser ? `, ${backfillResult.missingUser} with no matching user doc` : ""}).`
              : `Nothing to patch (scanned ${backfillResult.scanned}, all already had names${backfillResult.missingUser ? `; ${backfillResult.missingUser} orphaned` : ""}).`}
        </div>
      )}

      {/* ─── ORGANISATIONS ─────────────────────────────────────────── */}
      <section className="mb-6">
        <h2 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">
          Organisations ({orgsBuckets.length})
        </h2>
        <div className="space-y-2">
          {orgsBuckets.length === 0 ? (
            <p className="text-sm text-gray-400 py-4">No organisations.</p>
          ) : orgsBuckets.map(({ org, admins, regular, pending }) => {
            const expanded = !!expandedOrgs[org.orgId];
            const isOrgActive = org.isActive !== false;
            return (
              <div key={org.orgId} className={`rounded-xl border ${isOrgActive ? "border-gray-200 bg-white" : "border-red-200 bg-red-50"}`}>
                <button
                  type="button"
                  onClick={() => toggleOrg(org.orgId)}
                  className="w-full flex items-center gap-3 p-3 text-left hover:bg-gray-50 rounded-xl"
                >
                  <svg className={`w-4 h-4 text-gray-400 transition-transform ${expanded ? "rotate-90" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-sm text-gray-900">🏢 {org.name || org.orgId}</span>
                      {!isOrgActive && <span className="text-[10px] bg-red-100 text-red-600 px-1.5 py-0.5 rounded-full">deactivated</span>}
                    </div>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {admins.length} admin{admins.length === 1 ? "" : "s"}
                      {" · "}{regular.length} member{regular.length === 1 ? "" : "s"}
                      {pending.length > 0 && <> · <span className="text-amber-700 font-semibold">{pending.length} pending</span></>}
                      {" · "}<span className="text-gray-600">{orgDeviceCounts[org.orgId] ?? 0} device{(orgDeviceCounts[org.orgId] ?? 0) === 1 ? "" : "s"}</span>
                    </p>
                  </div>
                </button>

                {expanded && (
                  <div className="px-3 pb-3 space-y-3">
                    {admins.length > 0 && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1 px-1">Admins</p>
                        <div className="space-y-1.5">
                          {admins.map(({ user }) => <UserRow key={user.uid} u={user} membershipRole="admin" />)}
                        </div>
                      </div>
                    )}
                    {regular.length > 0 && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1 px-1">Members</p>
                        <div className="space-y-1.5">
                          {regular.map(({ user }) => <UserRow key={user.uid} u={user} membershipRole="viewer" />)}
                        </div>
                      </div>
                    )}
                    {pending.length > 0 && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-amber-700 mb-1 px-1">Pending approval</p>
                        <div className="space-y-1.5">
                          {pending.map(({ user }) => <UserRow key={user.uid} u={user} membershipRole="pending" />)}
                        </div>
                      </div>
                    )}
                    {admins.length === 0 && regular.length === 0 && pending.length === 0 && (
                      <p className="text-xs text-gray-400 py-2 px-1">No members in this organisation.</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* ─── ORPHANED org users (data drift — surfaced for cleanup) ──── */}
      {orphans.length > 0 && (
        <section className="mb-6">
          <h2 className="text-xs font-bold uppercase tracking-wider text-red-700 mb-2">
            Unlinked org users ({orphans.length})
            <span className="ml-2 font-normal text-[10px] text-gray-500 normal-case tracking-normal">
              — user doc says orgAdmin/orgMember but no membership record exists
            </span>
          </h2>
          <div className="space-y-1.5">
            {orphans.map((u) => <UserRow key={u.uid} u={u} />)}
          </div>
        </section>
      )}

      {/* ─── INDIVIDUAL USERS ──────────────────────────────────────── */}
      <section className="mb-6">
        <h2 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">
          Individual users ({indivUsers.length})
        </h2>
        <div className="space-y-1.5">
          {indivUsers.length === 0 ? (
            <p className="text-sm text-gray-400 py-4">No individual users.</p>
          ) : indivUsers.map((u) => <UserRow key={u.uid} u={u} />)}
        </div>
      </section>

      {/* ─── SUPER ADMINS ──────────────────────────────────────────── */}
      <section className="mb-6">
        <h2 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">
          Super admins ({superAdmins.length})
        </h2>
        <div className="space-y-1.5">
          {superAdmins.length === 0 ? (
            <p className="text-sm text-gray-400 py-4">No super admins.</p>
          ) : superAdmins.map((u) => <UserRow key={u.uid} u={u} />)}
        </div>
      </section>

      {/* Org-picker modal — required when promoting a user to an org role.
          Prevents the broken 'orgAdmin with orgId=null' state that leaves
          /org page spinning forever. */}
      {rolePickTarget && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => !rolePickSaving && setRolePickTarget(null)}>
          <div className="bg-white rounded-xl p-6 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-2">Assign to organisation</h3>
            <p className="text-sm text-gray-700 mb-4">
              Making <strong>{rolePickTarget.displayName || rolePickTarget.email}</strong>
              {" "}an <strong>{rolePickNewRole}</strong>. Pick which organisation.
            </p>

            <label className="block text-xs text-gray-500 mb-1">Organisation</label>
            <select
              value={rolePickOrgId}
              onChange={(e) => { setRolePickOrgId(e.target.value); setRolePickError(""); }}
              disabled={rolePickSaving}
              className="w-full px-3 py-2 border border-gray-300 rounded text-sm mb-3 bg-white"
            >
              <option value="">— Select an organisation —</option>
              {Object.values(orgsMap).map((o) => (
                <option key={o.orgId} value={o.orgId}>{o.name || o.orgId}</option>
              ))}
              <option value="__new__">+ Create new organisation…</option>
            </select>

            {rolePickOrgId === "__new__" && (
              <>
                <label className="block text-xs text-gray-500 mb-1">New organisation name</label>
                <input
                  type="text"
                  value={rolePickNewOrgName}
                  onChange={(e) => { setRolePickNewOrgName(e.target.value); setRolePickError(""); }}
                  placeholder="e.g. Kalpataru Group"
                  disabled={rolePickSaving}
                  className="w-full px-3 py-2 border border-gray-300 rounded text-sm mb-2"
                />
              </>
            )}

            {rolePickError && <p className="text-red-500 text-xs mb-2">{rolePickError}</p>}

            <div className="flex gap-2 mt-2">
              <button
                onClick={() => setRolePickTarget(null)}
                disabled={rolePickSaving}
                className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={confirmRolePick}
                disabled={rolePickSaving}
                className="flex-1 py-2 bg-blue-600 text-white rounded text-sm hover:bg-blue-700 disabled:opacity-50"
              >
                {rolePickSaving ? "Saving..." : "Assign"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete-confirm modal — type-name pattern to prevent accidental clicks. */}
      {deleteTarget && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => !deleting && setDeleteTarget(null)}>
          <div className="bg-white rounded-xl p-6 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg text-red-600 mb-2">Delete user permanently</h3>
            <p className="text-sm text-gray-700 mb-3">
              This will remove <strong>{deleteTarget.displayName || deleteTarget.email}</strong> from Firebase Auth,
              wipe their profile, org membership, device subscriptions, and FCM tokens. This action cannot be undone.
            </p>
            <p className="text-sm text-gray-700 mb-2">
              Type the user's email to confirm:
              <span className="block font-mono text-xs bg-gray-100 rounded px-2 py-1 mt-1">{deleteTarget.email}</span>
            </p>
            <input
              type="text"
              value={deleteConfirmText}
              onChange={(e) => { setDeleteConfirmText(e.target.value); setDeleteError(""); }}
              placeholder="Type email exactly"
              disabled={deleting}
              className="w-full px-3 py-2 border border-gray-300 rounded text-sm focus:outline-none focus:ring-2 focus:ring-red-500"
            />
            {deleteError && <p className="text-red-500 text-xs mt-2">{deleteError}</p>}
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
                className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                disabled={deleting}
                className="flex-1 py-2 bg-red-600 text-white rounded text-sm hover:bg-red-700 disabled:opacity-50"
              >
                {deleting ? "Deleting..." : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* User subscriptions modal */}
      {selectedUser && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setSelectedUser(null)}>
          <div className="bg-white rounded-xl p-6 w-full max-w-md max-h-[70vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">{selectedUser.displayName || selectedUser.email}</h3>
            <p className="text-xs text-gray-500 mb-4">Subscribed Devices</p>

            {loadingSubs ? (
              <div className="flex justify-center py-4"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div></div>
            ) : userSubs.length === 0 ? (
              <p className="text-gray-400 text-sm text-center py-4">No subscriptions</p>
            ) : (
              <div className="space-y-2">
                {userSubs.map((s) => (
                  <div key={s.deviceCode} className="bg-gray-50 rounded-lg p-3 flex items-center justify-between">
                    <div>
                      <p className="font-mono text-xs font-semibold">{s.deviceCode}</p>
                      <p className="text-xs text-gray-500">{s.deviceName || "—"}</p>
                    </div>
                    <button onClick={async () => {
                      if (!confirm("Remove " + s.deviceCode + " from this user?")) return;
                      await removeSubscriber(s.deviceCode, selectedUser.uid);
                      setUserSubs(userSubs.filter(x => x.deviceCode !== s.deviceCode));
                    }} className="text-xs text-red-500 hover:text-red-700">Remove</button>
                  </div>
                ))}
              </div>
            )}

            <button onClick={() => setSelectedUser(null)} className="w-full mt-4 py-2 bg-gray-100 text-gray-600 rounded-lg text-sm">
              Close
            </button>
          </div>
        </div>
      )}

      {/* Create User modal — super-admin can create any role for any
          org directly, without the user needing to self-register first.
          Secondary Firebase app handles the signup so the super-admin
          session stays intact (see createUserAsSuperAdmin). */}
      {showCreate && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => !newCreating && setShowCreate(false)}
        >
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full p-5" onClick={(e) => e.stopPropagation()}>
            {!newConfirm ? (
              <>
                <h2 className="font-semibold text-gray-900 mb-3">Create User</h2>
                <div className="space-y-3">
                  <input
                    type="text" placeholder="Full name" value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                  />
                  <input
                    type="email" placeholder="Email" value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                  />
                  <div className="relative">
                    <input
                      type={newShowPassword ? "text" : "password"}
                      placeholder="Password (min 6 chars)"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      className="w-full px-3 py-2 pr-10 border border-gray-300 rounded-lg text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => setNewShowPassword(!newShowPassword)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                    >
                      {newShowPassword ? (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                        </svg>
                      ) : (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                        </svg>
                      )}
                    </button>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Role</label>
                    <select
                      value={newRole}
                      onChange={(e) => { setNewRole(e.target.value); setNewOrgId(""); }}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                    >
                      <option value="individual">Individual</option>
                      <option value="orgMember">Organisation Member</option>
                      <option value="orgAdmin">Organisation Admin</option>
                      <option value="superadmin">Super Admin</option>
                    </select>
                  </div>
                  {needsOrgForNewRole && (
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Organisation</label>
                      {orgsList.length === 0 ? (
                        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                          No organisations exist yet. Create one via Admin → Organisations first.
                        </p>
                      ) : (
                        <select
                          value={newOrgId}
                          onChange={(e) => setNewOrgId(e.target.value)}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                        >
                          <option value="">— pick an organisation —</option>
                          {orgsList.map((o) => (
                            <option key={o.orgId} value={o.orgId}>{o.name || o.orgId}</option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}
                  {newError && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">{newError}</p>}
                </div>
                <div className="flex gap-2 mt-4">
                  <button
                    onClick={() => setShowCreate(false)}
                    disabled={newCreating}
                    className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => { setNewError(""); setNewConfirm(true); }}
                    disabled={newCreating}
                    className="flex-1 py-2 bg-blue-600 text-white rounded text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
                  >
                    Continue
                  </button>
                </div>
              </>
            ) : (
              <>
                <h2 className="font-semibold text-gray-900 mb-3">Confirm user creation</h2>
                <div className="text-sm text-gray-800 bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-1">
                  <div><span className="text-gray-500">Name:</span> <span className="font-medium">{newName}</span></div>
                  <div><span className="text-gray-500">Email:</span> <span className="font-medium">{newEmail}</span></div>
                  <div><span className="text-gray-500">Role:</span> <span className="font-medium">
                    {newRole === "individual"  && "Individual"}
                    {newRole === "orgMember"   && "Organisation Member"}
                    {newRole === "orgAdmin"    && "Organisation Admin"}
                    {newRole === "superadmin"  && "Super Admin"}
                  </span></div>
                  {needsOrgForNewRole && (
                    <div><span className="text-gray-500">Organisation:</span> <span className="font-medium">{orgsMap[newOrgId]?.name || newOrgId}</span></div>
                  )}
                </div>
                {newError && <p className="mt-2 text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">{newError}</p>}
                <div className="flex gap-2 mt-4">
                  <button
                    onClick={() => setNewConfirm(false)}
                    disabled={newCreating}
                    className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
                  >
                    Back
                  </button>
                  <button
                    onClick={handleCreateUser}
                    disabled={newCreating}
                    className="flex-1 py-2 bg-blue-600 text-white rounded text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center gap-1.5"
                  >
                    {newCreating && (
                      <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                        <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                        <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" fill="none" className="opacity-75" />
                      </svg>
                    )}
                    {newCreating ? "Creating…" : "Create user"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
