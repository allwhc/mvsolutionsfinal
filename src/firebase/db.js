import {
  doc, setDoc, getDoc, getDocs, updateDoc, deleteDoc, addDoc,
  collection, query, where, serverTimestamp, writeBatch,
} from "firebase/firestore";
import { db } from "./config";

// ── Users ──
export async function createUserDoc(uid, data) {
  await setDoc(doc(db, "users", uid), {
    ...data,
    createdAt: serverTimestamp(),
    lastLogin: serverTimestamp(),
  });
}

export async function getUserDoc(uid) {
  const snap = await getDoc(doc(db, "users", uid));
  return snap.exists() ? { uid, ...snap.data() } : null;
}

export async function updateUserDoc(uid, data) {
  await updateDoc(doc(db, "users", uid), data);
}

export async function getAllUsers() {
  const snap = await getDocs(collection(db, "users"));
  return snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
}

// ── Orgs ──
export async function createOrg(orgId, data) {
  await setDoc(doc(db, "orgs", orgId), {
    ...data,
    memberCount: 1,
    status: "active",
    createdAt: serverTimestamp(),
  });
}

export async function getOrg(orgId) {
  const snap = await getDoc(doc(db, "orgs", orgId));
  return snap.exists() ? { orgId, ...snap.data() } : null;
}

export async function getAllOrgs() {
  const snap = await getDocs(collection(db, "orgs"));
  return snap.docs.map((d) => ({ orgId: d.id, ...d.data() }));
}

export async function updateOrg(orgId, data) {
  await updateDoc(doc(db, "orgs", orgId), data);
}

// Superadmin: delete an org container in full. Wipes:
//   - orgs/<orgId> itself
//   - orgMembers/<orgId>/members/*   (all member entries)
//   - orgGroups/<orgId>/groups/*     (all groups)
//   - Each member's users/<uid> doc: role→individual, orgId/orgName→null
//     (users stay, they just become individual accounts again)
//
// Member auth accounts + device subscriptions are NOT touched. Admin can
// separately delete individual users if needed. This is atomic-ish: if
// something fails partway, admin can retry safely because each step is
// idempotent.
export async function deleteOrg(orgId) {
  // 1. Snapshot member uids so we can update their user docs after wipe.
  const membersSnap = await getDocs(collection(db, "orgMembers", orgId, "members"));
  const memberUids = membersSnap.docs.map((d) => d.id);

  // 2. Delete every member entry
  for (const m of membersSnap.docs) {
    await deleteDoc(m.ref);
  }

  // 3. Delete every group
  const groupsSnap = await getDocs(collection(db, "orgGroups", orgId, "groups"));
  for (const g of groupsSnap.docs) {
    await deleteDoc(g.ref);
  }

  // 3b. Delete every device attachment
  const orgDevSnap = await getDocs(collection(db, "orgDevices", orgId, "devices"));
  for (const d of orgDevSnap.docs) {
    await deleteDoc(d.ref);
  }

  // 4. Downgrade each member's user doc to individual
  for (const uid of memberUids) {
    try {
      await updateDoc(doc(db, "users", uid), {
        role: "individual",
        orgId: null,
        orgName: null,
      });
    } catch { /* user doc may already be gone — non-fatal */ }
  }

  // 5. Finally the org doc itself
  await deleteDoc(doc(db, "orgs", orgId));
}

// ── Org Members ──
// Two-status model:
//   "pending" → self-joined via invite, waiting for orgAdmin approval.
//               user doc gets pendingOrgId (NOT orgId) so isOrgMember()
//               rule fails — they can't see any org data yet.
//   "active"  → orgAdmin approved (or admin created them directly).
//               user doc gets orgId + role "orgMember" — dashboard works.
// displayName + email are denormalised onto the membership record so
// orgAdmin doesn't need to read each member's /users/<uid> doc (which
// the users rule blocks — only the user themselves or superadmin can).
export async function addOrgMember(orgId, uid, data) {
  await setDoc(doc(db, "orgMembers", orgId, "members", uid), {
    ...data,
    addedAt: serverTimestamp(),
  });
}

// Role change on an existing member. Keeps the two sources in sync:
// the membership record (what the Members list reads) and the user doc
// (what route gates + nav visibility read). Writing only one of these
// was the long-standing bug where a "promoted" admin kept seeing
// /org redirect them back to /dashboard.
//   newMembershipRole: "admin" | "viewer"
//   newUserRole:       "orgAdmin" | "orgMember"
export async function updateOrgMemberRole(orgId, uid, newMembershipRole, newUserRole) {
  await updateDoc(doc(db, "orgMembers", orgId, "members", uid), { role: newMembershipRole });
  await updateDoc(doc(db, "users", uid), { role: newUserRole });
}

export async function getOrgMembers(orgId) {
  const snap = await getDocs(collection(db, "orgMembers", orgId, "members"));
  return snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
}

// Back-fill missing displayName/email on existing orgMembers records.
// Historical rows (written before we started denormalising user fields
// onto the membership doc) show up as "Unknown" in the Org Members list
// because that page can't read /users/<uid> for non-self members
// (Firestore rule blocks it). Super-admin can read all user docs, so
// they run this once to patch the legacy rows. Idempotent — skips rows
// that already have the fields.
//
// Returns { scanned, patched, skipped, missingUser } so the UI can
// report what happened.
export async function backfillOrgMemberNames(orgIds, usersByUid) {
  let scanned = 0, patched = 0, skipped = 0, missingUser = 0;
  for (const orgId of orgIds) {
    let members;
    try { members = await getOrgMembers(orgId); }
    catch { continue; }
    for (const m of members) {
      scanned++;
      const hasName  = typeof m.displayName === "string" && m.displayName.length > 0;
      const hasEmail = typeof m.email === "string" && m.email.length > 0;
      if (hasName && hasEmail) { skipped++; continue; }
      const u = usersByUid[m.uid];
      if (!u) { missingUser++; continue; }
      const patch = {};
      if (!hasName  && u.displayName) patch.displayName = u.displayName;
      if (!hasEmail && u.email)       patch.email       = u.email;
      if (Object.keys(patch).length === 0) { skipped++; continue; }
      try {
        await updateDoc(doc(db, "orgMembers", orgId, "members", m.uid), patch);
        patched++;
      } catch { /* best-effort; keep going */ }
    }
  }
  return { scanned, patched, skipped, missingUser };
}

// Fetch membership records for several orgs in parallel. Returns a map
// { orgId -> [{uid, role, status, displayName, email, ...}] }. Used by
// the super-admin Users page to group users by org + sub-group them
// into Admins / Members / Pending in one render pass.
export async function getOrgMembersMap(orgIds) {
  const entries = await Promise.all(
    orgIds.map(async (orgId) => {
      try { return [orgId, await getOrgMembers(orgId)]; }
      catch { return [orgId, []]; }
    })
  );
  const map = {};
  entries.forEach(([orgId, members]) => { map[orgId] = members; });
  return map;
}

// Approve a pending self-join. OrgAdmin can only flip the membership
// record itself — Firestore rules block writes to another user's
// /users/{uid} doc, so we can't touch orgId/role from here. Instead
// the approved user self-promotes on next AuthContext refresh (see
// promoteSelfIfApproved in AuthContext.jsx): they read their own
// membership record, notice status=active, then write their own
// user doc with orgId + role=orgMember. Self-writes are permitted.
export async function approveOrgMember(orgId, uid, adminUid) {
  await updateDoc(doc(db, "orgMembers", orgId, "members", uid), {
    status: "active",
    approvedBy: adminUid,
    approvedAt: serverTimestamp(),
  });
  // Bump the seat count now that this member is actually taking a
  // seat. Pending members don't count toward the 10-cap (per Vishal's
  // choice — otherwise admin could get stuck at 10 with unapproved
  // joiners hogging seats).
  try {
    const orgSnap = await getDoc(doc(db, "orgs", orgId));
    if (orgSnap.exists()) {
      const cur = orgSnap.data().memberCount || 0;
      await updateDoc(doc(db, "orgs", orgId), { memberCount: cur + 1 });
    }
  } catch (e) {
    console.warn("approveOrgMember: memberCount bump failed:", e);
  }
}

// Reject a pending self-join. OrgAdmin can only delete the membership
// record — they can't write to the target user's /users/{uid} doc
// (rules block cross-user writes). The rejected user self-heals on
// next AuthContext refresh: promoteSelfIfApproved reads their own
// membership record, sees it's missing, and clears pendingOrgId
// from their own user doc.
export async function rejectOrgMember(orgId, uid) {
  await deleteDoc(doc(db, "orgMembers", orgId, "members", uid));
}

// Revoke an approved member. Drops the membership record and
// decrements memberCount if the member was actually active. The
// removed user's dashboard breaks the moment they lose their
// membership — but rules block us from touching their user doc.
// They self-heal on next AuthContext load: promoteSelfIfApproved
// notices they have orgId set but no membership record for that org
// and clears the stale orgId, dropping them back to individual mode.
export async function removeOrgMember(orgId, uid) {
  let wasActive = false;
  try {
    const m = await getDoc(doc(db, "orgMembers", orgId, "members", uid));
    if (m.exists()) wasActive = (m.data().status || "active") === "active";
  } catch { /* fall through — default to not decrementing */ }

  await deleteDoc(doc(db, "orgMembers", orgId, "members", uid));
  if (wasActive) {
    try {
      const orgSnap = await getDoc(doc(db, "orgs", orgId));
      if (orgSnap.exists()) {
        const cur = orgSnap.data().memberCount || 0;
        if (cur > 0) await updateDoc(doc(db, "orgs", orgId), { memberCount: cur - 1 });
      }
    } catch (e) {
      console.warn("removeOrgMember: memberCount decrement failed:", e);
    }
  }
}

// ── Org Groups ──
export async function createOrgGroup(orgId, groupId, data) {
  await setDoc(doc(db, "orgGroups", orgId, "groups", groupId), {
    ...data,
    createdAt: serverTimestamp(),
  });
}

export async function getOrgGroups(orgId) {
  const snap = await getDocs(collection(db, "orgGroups", orgId, "groups"));
  return snap.docs.map((d) => ({ groupId: d.id, ...d.data() }));
}

export async function updateOrgGroup(orgId, groupId, data) {
  await updateDoc(doc(db, "orgGroups", orgId, "groups", groupId), data);
}

export async function deleteOrgGroup(orgId, groupId) {
  await deleteDoc(doc(db, "orgGroups", orgId, "groups", groupId));
}

// ── Org Devices — the shared device list for an org ─────────────────
// Simplistic model: org owns devices, every member sees every device
// automatically, only orgAdmin can add/remove. Replaces per-user
// subscriptions for accounts that belong to an org.
export async function getOrgDevices(orgId) {
  const snap = await getDocs(collection(db, "orgDevices", orgId, "devices"));
  return snap.docs.map((d) => ({ deviceCode: d.id, ...d.data() }));
}

export async function addDeviceToOrg(orgId, deviceCode, deviceName, addedByUid) {
  await setDoc(doc(db, "orgDevices", orgId, "devices", deviceCode), {
    deviceName: deviceName || deviceCode,
    addedAt: serverTimestamp(),
    addedBy: addedByUid,
  });
}

// Detach a device from an org AND (unless the device is marked
// accessMode="open") wipe all non-owner personal subscribers.
// Rule locked 2026-12-09:
//   - private device (accessMode="invite" | "pin" | unset default):
//     non-owner personal subs lose access; owner (if any) keeps their
//     subscription row. Reasserts ownership control after an org
//     takeover.
//   - open device: no subscriber wipe. "open" is super-admin's
//     declaration that this device is explicitly shared/public, so
//     org changes shouldn't kick anyone off.
//
// Also used by super-admin transferDeviceToOrg/User helpers — same
// wipe semantics apply to intentional moves, matching the spec.
//
// NOT transactional across all deletes — on partial failure, caller
// can retry. Firestore limit of 500 ops/batch caps us at ~250
// subscriber-pairs per org-detach; realistically 5-20 subs.
export async function removeDeviceFromOrg(orgId, deviceCode) {
  // Step 1: delete the org-attachment doc (always).
  await deleteDoc(doc(db, "orgDevices", orgId, "devices", deviceCode));

  // Step 2: inspect the device's accessMode. If "open", we're done —
  // personal subscribers all stay. Falls back to "invite" when unset
  // (matches Subscribe.jsx default — safer, respects owner intent).
  const catSnap = await getDoc(doc(db, "deviceCatalog", deviceCode));
  if (!catSnap.exists()) return;
  const cat = catSnap.data();
  const accessMode = cat.accessMode || "invite";
  if (accessMode === "open") return;

  // Step 3: private device → wipe non-owner personal subs.
  const ownerUid = cat.ownerUid || null;
  const subsSnap = await getDocs(collection(db, "deviceSubscribers", deviceCode, "subscribers"));
  if (subsSnap.empty) return;

  const batch = writeBatch(db);
  let batchedCount = 0;
  for (const subDoc of subsSnap.docs) {
    const subUid = subDoc.id;
    if (ownerUid && subUid === ownerUid) continue;   // Owner keeps access
    batch.delete(doc(db, "subscriptions", subUid, "devices", deviceCode));
    batch.delete(doc(db, "deviceSubscribers", deviceCode, "subscribers", subUid));
    batchedCount += 2;
  }
  // deviceCatalog.subscriberCount: not updated here. It's
  // informational and stays in-sync naturally via subscribe/unsubscribe
  // paths; worth correcting in a later cleanup pass if drift matters.
  if (batchedCount > 0) await batch.commit();
}

// Pre-flight helper for the confirm dialog. Returns counts the UI can
// show so org admin sees exactly what happens before clicking Remove.
//
// Returns:
//   {
//     ownerInfo: { uid, name, email } | null,
//     personalSubCount: N,    // total subs via subscriptions/<uid>/devices/<code>
//     nonOwnerSubCount: N,    // subs excluding owner (the ones that'd be wiped)
//     accessMode: "invite" | "pin" | "open",
//     willWipe: bool,         // false iff accessMode === "open"
//   }
export async function getRemoveFromOrgImpact(orgId, deviceCode) {
  const catSnap = await getDoc(doc(db, "deviceCatalog", deviceCode));
  if (!catSnap.exists()) {
    return { ownerInfo: null, personalSubCount: 0, nonOwnerSubCount: 0, accessMode: "invite", willWipe: true };
  }
  const cat = catSnap.data();
  const accessMode = cat.accessMode || "invite";
  const ownerUid = cat.ownerUid || null;

  let ownerInfo = null;
  if (ownerUid) {
    try {
      const u = await getDoc(doc(db, "users", ownerUid));
      if (u.exists()) {
        const d = u.data();
        ownerInfo = { uid: ownerUid, name: d.displayName || null, email: d.email || null };
      } else {
        ownerInfo = { uid: ownerUid, name: null, email: null };
      }
    } catch { ownerInfo = { uid: ownerUid, name: null, email: null }; }
  }

  const subsSnap = await getDocs(collection(db, "deviceSubscribers", deviceCode, "subscribers"));
  const personalSubCount = subsSnap.size;
  const nonOwnerSubCount = ownerUid
    ? subsSnap.docs.filter((d) => d.id !== ownerUid).length
    : personalSubCount;

  return {
    ownerInfo,
    personalSubCount,
    nonOwnerSubCount,
    accessMode,
    willWipe: accessMode !== "open",
  };
}

export async function isDeviceInOrg(orgId, deviceCode) {
  const snap = await getDoc(doc(db, "orgDevices", orgId, "devices", deviceCode));
  return snap.exists();
}

// Find which org (if any) a device is currently attached to. Scans every
// org's orgDevices subcollection — at current fleet scale (handful of
// orgs) this is cheap. Returns { orgId, orgName } for the first match
// found, or null if the device is attached to no org.
//
// Used by addDeviceToOrgGuarded + the Subscribe flow to enforce that a
// device belongs to exactly ONE org at a time. This replaces the
// silent-dual-attachment bug where scanning a QR for a device already
// in org A added it to org B too, leaving the device in both orgs'
// device lists and breaking the Admin > Devices Organisation filter
// (deviceOrgMap couldn't decide which org to point to).
export async function findDeviceOrgAttachment(deviceCode) {
  const orgs = await getAllOrgs();
  for (const o of orgs) {
    const inOrg = await isDeviceInOrg(o.orgId, deviceCode);
    if (inOrg) return { orgId: o.orgId, orgName: o.name || o.orgId };
  }
  return null;
}

// Safer variant of addDeviceToOrg — checks first that the device is
// not already attached to any OTHER org. Returns { ok: true } on
// success or { ok: false, reason: "...", currentOrg: {...} } on refusal.
// Callers (Subscribe.jsx, super-admin UIs that aren't explicitly
// transferring) should use this instead of raw addDeviceToOrg.
//
// Super-admin transfer flows use transferDeviceToOrg below, which
// atomically removes-from-old + adds-to-new.
export async function addDeviceToOrgGuarded(orgId, deviceCode, deviceName, addedByUid) {
  const current = await findDeviceOrgAttachment(deviceCode);
  if (current && current.orgId !== orgId) {
    return {
      ok: false,
      reason: "already_in_other_org",
      currentOrg: current,
    };
  }
  await addDeviceToOrg(orgId, deviceCode, deviceName, addedByUid);
  return { ok: true };
}

// Super-admin-only: move a device from one org to another. Removes the
// old-org attachment first, then adds the new. Falls back to a simple
// add if the device is currently unattached. Not transactional — a
// failure between the two operations leaves the device unattached;
// super-admin can retry.
//
// Pass newOrgId = null to RELEASE from org entirely (device becomes
// unattached, available for individual subscription or re-assignment).
export async function transferDeviceToOrg(deviceCode, newOrgId, deviceName, superAdminUid) {
  const current = await findDeviceOrgAttachment(deviceCode);
  if (current) {
    await removeDeviceFromOrg(current.orgId, deviceCode);
  }
  if (newOrgId) {
    await addDeviceToOrg(newOrgId, deviceCode, deviceName, superAdminUid);
  }
  return { ok: true, previousOrg: current || null, newOrg: newOrgId };
}

// Super-admin-only: transfer a device's ownership to an INDIVIDUAL user
// (the mirror of transferDeviceToOrg). Removes any existing org
// attachment, sets the user as the sole owner on deviceCatalog, and
// creates their subscription docs so the device appears on their
// dashboard. Pass newOwnerUid = null to just release (clear ownership
// + org attachment).
//
// Scope: picker in Owner modal under "Individuals" section. Picking an
// org puts the device into orgDevices (via transferDeviceToOrg); picking
// an individual puts ownerUid on the catalog. Mutually exclusive — one
// device has at most one path at a time. If called on a device that was
// org-attached, the org attachment is cleared first.
export async function transferDeviceToUser(deviceCode, newOwnerUid, deviceName, superAdminUid) {
  // Clear any existing org attachment first — a device can't
  // simultaneously be org-attached AND individual-owned.
  const currentOrg = await findDeviceOrgAttachment(deviceCode);
  if (currentOrg) {
    await removeDeviceFromOrg(currentOrg.orgId, deviceCode);
  }

  // Clear previous individual owner's subscription (if any) — the new
  // owner replaces them. Previous owner loses the device from their
  // dashboard; by design per the "one owner at a time" rule.
  const existing = await getDevice(deviceCode);
  const previousOwnerUid = existing?.ownerUid || null;
  if (previousOwnerUid && previousOwnerUid !== newOwnerUid) {
    try {
      await deleteDoc(doc(db, "subscriptions", previousOwnerUid, "devices", deviceCode));
      await deleteDoc(doc(db, "deviceSubscribers", deviceCode, "subscribers", previousOwnerUid));
    } catch { /* ignore if already gone */ }
  }

  if (newOwnerUid) {
    // Reuse subscribeToDevice to create the subscription pair + flip
    // ownerUid in the catalog. isSuperAdmin=false so ownership actually
    // sticks (superadmin would be forced to isOwner=false otherwise).
    await subscribeToDevice(newOwnerUid, deviceCode, deviceName, true, false);
  } else {
    // Pure release: just null out ownerUid on the catalog.
    await updateDoc(doc(db, "deviceCatalog", deviceCode), {
      ownerUid: null,
    });
  }

  return {
    ok: true,
    previousOrg: currentOrg || null,
    previousOwnerUid,
    newOwnerUid,
  };
}

// ── Device Catalog ──
export async function registerDevice(deviceCode, data) {
  await setDoc(doc(db, "deviceCatalog", deviceCode), {
    ...data,
    subscriberCount: 0,
    createdAt: serverTimestamp(),
  });
}

export async function getDevice(deviceCode) {
  const snap = await getDoc(doc(db, "deviceCatalog", deviceCode));
  return snap.exists() ? { deviceCode, ...snap.data() } : null;
}

export async function getAllDevices() {
  const snap = await getDocs(collection(db, "deviceCatalog"));
  return snap.docs.map((d) => ({ deviceCode: d.id, ...d.data() }));
}

export async function updateDevice(deviceCode, data) {
  await updateDoc(doc(db, "deviceCatalog", deviceCode), data);
}

export async function deleteDeviceFromCatalog(deviceCode) {
  await deleteDoc(doc(db, "deviceCatalog", deviceCode));
}

// ── Device Warranty ──
// Warranty data lives on deviceCatalog alongside tankCapacityLitres,
// deviceName, cleanIntervalDays. Three fields:
//   warrantyActivatedAt    (Timestamp) — when warranty clock started
//   warrantyExpiresAt      (Timestamp) — when warranty ends
//   warrantyDurationMonths (number)    — convenience; expiry = activated + duration
// Edit activation → caller recomputes expiry = activation + duration.
// Edit duration dropdown → caller recomputes expiry.
// Edit expiry directly → duration becomes derived (we don't try to
// back-propagate to months — just store the explicit expiry).
export async function setDeviceWarranty(deviceCode, { activatedAt, expiresAt, durationMonths }) {
  const payload = {};
  if (activatedAt    !== undefined) payload.warrantyActivatedAt    = activatedAt;
  if (expiresAt      !== undefined) payload.warrantyExpiresAt      = expiresAt;
  if (durationMonths !== undefined) payload.warrantyDurationMonths = durationMonths;
  await updateDoc(doc(db, "deviceCatalog", deviceCode), payload);
}

// Bulk-set warranty on multiple devices at once (all same values).
// Admin-triggered from the Admin > Devices bulk actions row — intended
// for "Kalpataru's whole fleet: 1 year starting Jan 1" kind of flows.
//
// Continue-on-error: one failed write doesn't stop the loop. Returns
// { applied: N, failed: [{code, reason}] } so the UI can show which
// devices need manual follow-up. onProgress(done, total) lets the UI
// update a progress bar during the loop.
export async function bulkSetDeviceWarranty(deviceCodes, { activatedAt, expiresAt, durationMonths }, onProgress) {
  const result = { applied: 0, failed: [] };
  const total  = deviceCodes.length;
  for (let i = 0; i < total; i++) {
    const code = deviceCodes[i];
    try {
      await setDeviceWarranty(code, { activatedAt, expiresAt, durationMonths });
      result.applied++;
    } catch (e) {
      result.failed.push({ code, reason: e.message || String(e) });
    }
    if (onProgress) onProgress(i + 1, total);
  }
  return result;
}

// Seed warranty on every device that doesn't have it yet. Idempotent —
// never overwrites a device that already has warrantyActivatedAt set.
//
// For each unseeded device:
//   1. Read /devices/<code>/info from RTDB
//   2. Pick activation = info.firstBootAt (epoch seconds, convert to ms)
//                     || info.firstSeenAt (ms)
//                     || catalog.createdAt (Firestore Timestamp)
//                     || Date.now() as last resort
//   3. expiry = activation + 365 days
//   4. Write both to deviceCatalog
//
// Returns { seeded: N, skipped: N, failed: [{code, reason}] }.
// Caller shows a confirmation dialog + progress spinner.
export async function seedDeviceWarranties() {
  // Dynamic import of rtdb helpers so this file stays Firestore-only
  // from a dep-graph POV (seed runs rarely; cost is a one-time code-split
  // chunk, not a bundle regression on the main page).
  const { getDeviceInfo } = await import("./rtdb");
  const all = await getAllDevices();
  const result = { seeded: 0, skipped: 0, failed: [] };

  for (const d of all) {
    if (d.warrantyActivatedAt) {
      result.skipped++;
      continue;
    }
    try {
      const info = await getDeviceInfo(d.deviceCode);
      let activationMs;
      if (info?.firstBootAt && Number(info.firstBootAt) > 0) {
        activationMs = Number(info.firstBootAt) * 1000;
      } else if (info?.firstSeenAt && Number(info.firstSeenAt) > 0) {
        activationMs = Number(info.firstSeenAt);
      } else if (d.createdAt?.toMillis) {
        activationMs = d.createdAt.toMillis();
      } else {
        activationMs = Date.now();
      }
      const activatedAt = new Date(activationMs);
      const expiresAt   = new Date(activationMs + 365 * 24 * 3600 * 1000);
      await setDeviceWarranty(d.deviceCode, {
        activatedAt,
        expiresAt,
        durationMonths: 12,
      });
      result.seeded++;
    } catch (e) {
      result.failed.push({ code: d.deviceCode, reason: e.message || String(e) });
    }
  }
  return result;
}

// ── Pending Devices ──
export async function getPendingDevices() {
  const snap = await getDocs(collection(db, "pendingDevices"));
  return snap.docs.map((d) => ({ deviceCode: d.id, ...d.data() }));
}

export async function approvePendingDevice(deviceCode, pendingData, extraData = {}) {
  // pendingData comes from RTDB (passed by caller), not Firestore
  const deviceData = { ...pendingData, ...extraData };
  await registerDevice(deviceCode, deviceData);
  // Delete from RTDB pendingDevices
  const { ref, remove } = await import("firebase/database");
  const { rtdb } = await import("./config");
  await remove(ref(rtdb, "pendingDevices/" + deviceCode));
  return deviceData;
}

// ── Plans ──
export async function getPlan(planId) {
  const snap = await getDoc(doc(db, "plans", planId));
  return snap.exists() ? { planId, ...snap.data() } : null;
}

export async function getAllPlans() {
  const snap = await getDocs(collection(db, "plans"));
  return snap.docs.map((d) => ({ planId: d.id, ...d.data() }));
}

export async function createPlan(planId, data) {
  await setDoc(doc(db, "plans", planId), data);
}

export async function updatePlan(planId, data) {
  await updateDoc(doc(db, "plans", planId), data);
}

// ── Subscriptions ──
// Subscribe a user to a device.
//
// isSuperAdmin: pass true from the caller when the subscribing user is
// a SenseFlow superadmin. In that case we FORCE isOwner=false regardless
// of subscriber order — superadmin is treated as a permanent observer
// on every device (MV Solutions doesn't own the tanks customers bought).
// Their subscription record is written for dashboard visibility only,
// and deviceCatalog.ownerUid is never set to a superadmin's uid.
export async function subscribeToDevice(uid, deviceCode, deviceName, isOwner = false, isSuperAdmin = false) {
  // Superadmin can never own — enforced here so no caller can slip
  // isOwner=true through by accident (e.g. "first subscriber" logic
  // in Subscribe.jsx that doesn't know about the role).
  if (isSuperAdmin) isOwner = false;

  const batch = writeBatch(db);

  batch.set(doc(db, "subscriptions", uid, "devices", deviceCode), {
    subscribedAt: serverTimestamp(),
    deviceName: deviceName || deviceCode,
    isOwner,
  });

  batch.set(doc(db, "deviceSubscribers", deviceCode, "subscribers", uid), {
    subscribedAt: serverTimestamp(),
    uid,
    isOwner,
  });

  // If owner, update catalog with ownership info
  if (isOwner) {
    batch.update(doc(db, "deviceCatalog", deviceCode), {
      ownerUid: uid,
      subscriberCount: 1,
    });
  } else {
    // Increment subscriber count
    const device = await getDevice(deviceCode);
    if (device) {
      batch.update(doc(db, "deviceCatalog", deviceCode), {
        subscriberCount: (device.subscriberCount || 0) + 1,
      });
    }
  }

  await batch.commit();
}

// One-shot housekeeping: strip accidental superadmin ownership. Runs
// on superadmin login (see AuthContext). Cheap when nothing needs
// fixing — a single indexed query on deviceCatalog.ownerUid.
//
// Cleans up two artefacts:
//   1. deviceCatalog docs where ownerUid == this superadmin's uid
//      → set ownerUid = null (device becomes ownerless; next real
//        customer to subscribe becomes owner naturally, or admin
//        assigns via the Assign Owner tool)
//   2. subscriptions/<superadminUid>/devices/* with isOwner=true
//      → flip isOwner=false so future unsubscribe paths don't try
//        to run the ownership-transfer logic
//   3. deviceSubscribers/<code>/subscribers/<superadminUid>.isOwner
//      → same, keep the mirror consistent
//
// Silent — logs to console on any per-doc failure but never throws
// out of the function. Best-effort so a partial cleanup still improves
// state.
export async function cleanupSuperadminOwnership(superadminUid) {
  let cleaned = 0;
  try {
    // 1. Catalog docs the superadmin owns.
    const q = query(
      collection(db, "deviceCatalog"),
      where("ownerUid", "==", superadminUid),
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      try {
        await updateDoc(doc(db, "deviceCatalog", d.id), { ownerUid: null });
        cleaned++;
      } catch (e) {
        console.warn(`cleanupSuperadminOwnership: catalog ${d.id} failed:`, e);
      }
    }
  } catch (e) {
    console.warn("cleanupSuperadminOwnership: catalog query failed:", e);
  }

  // 2. Superadmin's own subscription records — clear isOwner flags.
  try {
    const subSnap = await getDocs(collection(db, "subscriptions", superadminUid, "devices"));
    for (const s of subSnap.docs) {
      if (s.data().isOwner) {
        try {
          await updateDoc(doc(db, "subscriptions", superadminUid, "devices", s.id), { isOwner: false });
          // Also fix the mirror if it exists.
          await updateDoc(doc(db, "deviceSubscribers", s.id, "subscribers", superadminUid), { isOwner: false })
            .catch(() => { /* mirror may not exist for legacy rows */ });
        } catch (e) {
          console.warn(`cleanupSuperadminOwnership: sub ${s.id} failed:`, e);
        }
      }
    }
  } catch (e) {
    console.warn("cleanupSuperadminOwnership: subs scan failed:", e);
  }
  return cleaned;
}

// Admin tool: reassign a device's ownerUid. Used when a device is
// stuck ownerless (e.g. after superadmin cleanup, or the original
// owner deleted their account). Superadmin-only from the UI side;
// Firestore rules already allow any authed update to deviceCatalog.
//
// Pass newOwnerUid=null to explicitly clear ownership.
// Also flips isOwner on the target user's subscription record + mirror
// so the "Owner" badge appears on their side without needing them to
// re-subscribe. If they don't have a subscription record yet, we skip
// those writes silently — the catalog.ownerUid alone is enough for
// isEffectiveOwner in the UI to grant them owner rights.
export async function assignDeviceOwner(deviceCode, newOwnerUid) {
  // Read the previous owner so we can strip their isOwner flag too.
  let prevOwnerUid = null;
  try {
    const snap = await getDoc(doc(db, "deviceCatalog", deviceCode));
    if (snap.exists()) prevOwnerUid = snap.data().ownerUid || null;
  } catch { /* ignore */ }

  await updateDoc(doc(db, "deviceCatalog", deviceCode), { ownerUid: newOwnerUid || null });

  // Strip isOwner from previous owner's subscription records.
  if (prevOwnerUid && prevOwnerUid !== newOwnerUid) {
    try { await updateDoc(doc(db, "subscriptions", prevOwnerUid, "devices", deviceCode), { isOwner: false }); }
    catch { /* record may not exist */ }
    try { await updateDoc(doc(db, "deviceSubscribers", deviceCode, "subscribers", prevOwnerUid), { isOwner: false }); }
    catch { /* mirror may not exist */ }
  }

  // Flip isOwner on the new owner's subscription records.
  if (newOwnerUid) {
    try { await updateDoc(doc(db, "subscriptions", newOwnerUid, "devices", deviceCode), { isOwner: true }); }
    catch { /* they might not be subscribed yet — that's OK */ }
    try { await updateDoc(doc(db, "deviceSubscribers", deviceCode, "subscribers", newOwnerUid), { isOwner: true }); }
    catch { /* mirror may not exist */ }
  }
}

export async function unsubscribeFromDevice(uid, deviceCode) {
  const batch = writeBatch(db);
  batch.delete(doc(db, "subscriptions", uid, "devices", deviceCode));
  batch.delete(doc(db, "deviceSubscribers", deviceCode, "subscribers", uid));

  // Check if this user was the owner
  const subSnap = await getDoc(doc(db, "subscriptions", uid, "devices", deviceCode));
  const wasOwner = subSnap.exists() && subSnap.data().isOwner;

  await batch.commit();

  // Transfer ownership if owner left
  if (wasOwner) {
    const remaining = await getDeviceSubscribers(deviceCode);
    if (remaining.length > 0) {
      // Oldest subscriber becomes new owner
      const sorted = remaining.sort((a, b) => (a.subscribedAt?.seconds || 0) - (b.subscribedAt?.seconds || 0));
      const newOwner = sorted[0];
      await updateDoc(doc(db, "subscriptions", newOwner.uid, "devices", deviceCode), { isOwner: true });
      await updateDoc(doc(db, "deviceSubscribers", deviceCode, "subscribers", newOwner.uid), { isOwner: true });
      await updateDevice(deviceCode, { ownerUid: newOwner.uid });
    } else {
      // No subscribers left — clear owner
      await updateDevice(deviceCode, { ownerUid: null, accessMode: "open", accessPin: null });
    }
  }

  // Decrement subscriber count
  const device = await getDevice(deviceCode);
  if (device && device.subscriberCount > 0) {
    await updateDevice(deviceCode, { subscriberCount: device.subscriberCount - 1 });
  }
}

export async function removeSubscriber(deviceCode, targetUid) {
  await deleteDoc(doc(db, "subscriptions", targetUid, "devices", deviceCode));
  await deleteDoc(doc(db, "deviceSubscribers", deviceCode, "subscribers", targetUid));
  const device = await getDevice(deviceCode);
  if (device && device.subscriberCount > 0) {
    await updateDevice(deviceCode, { subscriberCount: device.subscriberCount - 1 });
  }
}

export async function getUserSubscriptions(uid) {
  const snap = await getDocs(collection(db, "subscriptions", uid, "devices"));
  return snap.docs.map((d) => ({ deviceCode: d.id, ...d.data() }));
}

export async function getDeviceSubscribers(deviceCode) {
  const snap = await getDocs(collection(db, "deviceSubscribers", deviceCode, "subscribers"));
  return snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
}

export async function isSubscribed(uid, deviceCode) {
  const snap = await getDoc(doc(db, "subscriptions", uid, "devices", deviceCode));
  return snap.exists();
}

export async function isDeviceOwner(uid, deviceCode) {
  const snap = await getDoc(doc(db, "subscriptions", uid, "devices", deviceCode));
  return snap.exists() && snap.data().isOwner === true;
}

// ── Device Access Control ──
export async function setDeviceAccess(deviceCode, accessMode, accessPin = null) {
  const update = { accessMode };
  if (accessPin !== null) update.accessPin = accessPin;
  else if (accessMode !== "pin") update.accessPin = null;
  await updateDevice(deviceCode, update);
}

export async function createDeviceInvite(deviceCode, createdBy, maxUses = 5, expiryHours = 48) {
  const inviteId = Math.random().toString(36).substring(2, 10);
  await setDoc(doc(db, "deviceInvites", deviceCode, "invites", inviteId), {
    createdBy,
    createdAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + expiryHours * 60 * 60 * 1000),
    maxUses,
    usedCount: 0,
  });
  return inviteId;
}

export async function validateDeviceInvite(deviceCode, inviteId) {
  const snap = await getDoc(doc(db, "deviceInvites", deviceCode, "invites", inviteId));
  if (!snap.exists()) return false;
  const data = snap.data();
  if (data.usedCount >= data.maxUses) return false;
  if (data.expiresAt && data.expiresAt.toDate() < new Date()) return false;
  // Increment used count
  await updateDoc(doc(db, "deviceInvites", deviceCode, "invites", inviteId), {
    usedCount: data.usedCount + 1,
  });
  return true;
}

export async function getDeviceInvites(deviceCode) {
  const snap = await getDocs(collection(db, "deviceInvites", deviceCode, "invites"));
  return snap.docs.map((d) => ({ inviteId: d.id, ...d.data() }));
}

// ─────────────────────────────────────────────────────────────────
// Water tanker order log
// ─────────────────────────────────────────────────────────────────
// One document = one tanker delivery event. Can fill a single tank
// (95% case) or split across multiple tanks (multi-flat / multi-wing).
// Scoped by ownerScope + scopeId so the same collection serves both
// individual users and org accounts. Rules enforce access; helpers
// here just query + write.
//
// Document shape:
//   ownerScope:    "user" | "org"
//   scopeId:       <uid> | <orgId>
//   deliveredAt:   Firestore timestamp (defaults to now, editable)
//   supplier:      string (optional)
//   cost:          number ₹ (optional)
//   notes:         string (optional)
//   deliveries: [                            (>=1 entry, required)
//     { tankCode, tankName, volumeL }
//   ]
//   totalVolumeL:  derived sum for quick queries
//   createdBy:     uid of user who logged it
//   createdAt:     serverTimestamp
//   updatedAt:     serverTimestamp
export async function addTankerOrder(data) {
  const ref = await addDoc(collection(db, "tankerOrders"), {
    ...data,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

export async function updateTankerOrder(orderId, patch) {
  await updateDoc(doc(db, "tankerOrders", orderId), {
    ...patch,
    updatedAt: serverTimestamp(),
  });
}

export async function deleteTankerOrder(orderId) {
  await deleteDoc(doc(db, "tankerOrders", orderId));
}

// List tanker orders for a scope, sorted newest first. Client filters
// further by date/supplier/tank as needed — Firestore query indexes
// aren't worth setting up at expected volumes (<100 docs/month).
export async function listTankerOrders(ownerScope, scopeId) {
  const q = query(
    collection(db, "tankerOrders"),
    where("ownerScope", "==", ownerScope),
    where("scopeId",    "==", scopeId),
  );
  const snap = await getDocs(q);
  const rows = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }));
  // Sort by deliveredAt descending — most recent first for the log
  // table. Some legacy docs may not have deliveredAt; fall back to
  // createdAt to keep those visible.
  rows.sort((a, b) => {
    const ta = (a.deliveredAt?.toMillis?.() ?? a.createdAt?.toMillis?.() ?? 0);
    const tb = (b.deliveredAt?.toMillis?.() ?? b.createdAt?.toMillis?.() ?? 0);
    return tb - ta;
  });
  return rows;
}

// Fetch tanker deliveries that touched a specific device, within a
// timestamp range. Used by AnalyticsChart to render vertical
// markers on the tank's history chart at each delivery time.
//
// Client-side filter over the scope's full order set — cheap at
// expected volumes. Returns entries in shape:
//   [{ orderId, deliveredAt (ms), supplier, supplierPhone, cost,
//      totalVolumeL, myVolumeL, otherTanks: [{tankName}], notes }]
// where `myVolumeL` is this device's slice of a split, and
// `otherTanks` lists the sibling tanks in a split order.
export async function getTankerDeliveriesForDevice(ownerScope, scopeId, deviceCode, startTsMs, endTsMs) {
  const all = await listTankerOrders(ownerScope, scopeId);
  const results = [];
  for (const o of all) {
    const ts = (o.deliveredAt?.toMillis?.() ?? o.createdAt?.toMillis?.() ?? 0);
    if (!ts) continue;
    if (startTsMs && ts < startTsMs) continue;
    if (endTsMs   && ts > endTsMs)   continue;
    const myLeg = (o.deliveries || []).find((d) => d.tankCode === deviceCode);
    if (!myLeg) continue;
    const others = (o.deliveries || [])
      .filter((d) => d.tankCode !== deviceCode)
      .map((d) => ({ tankName: d.tankName || d.tankCode }));
    results.push({
      orderId:       o.orderId,
      deliveredAt:   ts,
      supplier:      o.supplier || null,
      supplierPhone: o.supplierPhone || null,
      vehicleNo:     o.vehicleNo || null,
      driverName:    o.driverName || null,
      driverPhone:   o.driverPhone || null,
      waterType:     o.waterType || null,
      receivedBy:    o.receivedBy || null,
      paymentStatus: o.paymentStatus || null,
      paymentMode:   o.paymentMode || null,
      cost:          o.cost ?? null,
      volumeL:       o.volumeL ?? o.totalVolumeL ?? null,
      otherTanks:    others,
      notes:         o.notes || null,
    });
  }
  // Ascending by time — Recharts references lay out best in order.
  results.sort((a, b) => a.deliveredAt - b.deliveredAt);
  return results;
}

// ─── Telegram notifications ─────────────────────────────────────────────
// Three-level access control:
//   L1  Super-admin grants capability on orgs/<orgId>.telegramNotifyEnabled
//       OR users/<uid>.telegramNotifyEnabled (individuals only)
//   L2  Org admin / individual ticks per-device
//       deviceCatalog/<code>.telegramNotifyEnabled
//   L3  Alerts fire when the device's existing alertLowPct / alertHighPct
//       thresholds (deviceCatalog) are crossed — no separate threshold
//
// Bot ownership: platform default; super-admin can set
// orgs/<orgId>.telegramBotToken (or users/<uid>.telegramBotToken) to
// override with a custom bot per customer. Token stored in Firestore
// doc — never exposed to client via claims; only super-admin page
// reads/writes it, display is masked in the UI.
//
// Hard caps (enforced server-side, no UI):
//   - 5 subscribers max per org / per individual (webhook rejects 6th)
//   - 500 trigger events per org per day (dispatcher drops silently
//     after cap; reset at IST midnight)
//   - 15-min cooldown per (device, alertType)
//   - state-based re-arm: fire once on downward cross, re-arm when
//     tank rises back above threshold

// Super-admin only. Enable/disable Telegram feature for a specific org.
// When false (or unset), `/org/notifications` route is hidden and no
// Telegram alerts fire for any device in the org.
export async function setOrgTelegramEnabled(orgId, enabled) {
  await updateDoc(doc(db, "orgs", orgId), {
    telegramNotifyEnabled: !!enabled,
  });
}

// Super-admin only. Set a custom bot token for an org (overrides the
// platform default). Pass empty string / null to clear and fall back to
// default. Token is written as-is — super-admin is the only role that
// can read orgs/<orgId> in full, so the raw token never reaches org
// admin or members via a direct doc fetch.
export async function setOrgTelegramBotToken(orgId, token) {
  await updateDoc(doc(db, "orgs", orgId), {
    telegramBotToken: token ? String(token).trim() : null,
  });
}

// Super-admin only. Same pair for individual users (role==="individual").
// Org members / orgAdmins DO NOT use these fields — they inherit from
// their org via setOrgTelegramEnabled. Only individuals need a
// user-row toggle because they have no org.
export async function setUserTelegramEnabled(uid, enabled) {
  await updateDoc(doc(db, "users", uid), {
    telegramNotifyEnabled: !!enabled,
  });
}
export async function setUserTelegramBotToken(uid, token) {
  await updateDoc(doc(db, "users", uid), {
    telegramBotToken: token ? String(token).trim() : null,
  });
}

// Org admin / individual: per-device opt-in for Telegram. Single bool
// (no separate Low/High). Alerts fire when existing
// alertLowPct/alertHighPct thresholds trip (if those aren't set, no
// alerts). deviceCatalog write — same Firestore rules path as warranty.
export async function setDeviceTelegramEnabled(deviceCode, enabled) {
  await updateDoc(doc(db, "deviceCatalog", deviceCode), {
    telegramNotifyEnabled: !!enabled,
  });
}

// List current subscribers for a given scope. Used on the admin
// notifications page (super-admin view all) and on /org/notifications
// and /profile/notifications (owner-scope view).
//
// scope = "org" | "user"
// scopeId = orgId | uid
//
// Returns [{ chatId, telegramFirstName, telegramUsername, subscribedAt, ... }]
export async function getTelegramSubscribers(scope, scopeId) {
  if (!scope || !scopeId) return [];
  const q = query(
    collection(db, "telegramSubscribers"),
    where("scope", "==", scope),
    where("scopeId", "==", scopeId),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ chatId: d.id, ...d.data() }));
}

// Count subscribers for a scope. Used by the webhook to enforce the
// 5-subscriber cap WITHOUT loading all docs when just a count is needed.
// Firestore doesn't have a free count(), but at 5-doc max per scope
// the regular getDocs is fine.
export async function countTelegramSubscribers(scope, scopeId) {
  const subs = await getTelegramSubscribers(scope, scopeId);
  return subs.length;
}

// Org admin / individual (or super-admin): remove a subscriber. Silent
// to the subscriber per design — they just stop receiving alerts, no
// bot message explaining why. If re-added they'll start receiving
// again normally.
export async function removeTelegramSubscriber(chatId) {
  await deleteDoc(doc(db, "telegramSubscribers", String(chatId)));
}
