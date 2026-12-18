// SenseFlow Cloud Functions — Phase 1: test notification only.
// Future phases will add RTDB-triggered event detection (level_empty, etc.)
// and the per-event dispatcher.

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onValueWritten } from "firebase-functions/v2/database";
import { onDocumentDeleted } from "firebase-functions/v2/firestore";
import { initializeApp, getApps } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getDatabase } from "firebase-admin/database";
import { getAuth } from "firebase-admin/auth";

// Idempotent init — telegram.js also guards against double-init when
// imported first. Either call site wins; whichever runs first creates
// the default app, the other no-ops.
if (getApps().length === 0) initializeApp();

const db = getFirestore();
const messaging = getMessaging();
const rtdb = getDatabase();
const adminAuth = getAuth();

// ────────────────────────────────────────────────────────────────
// Phase 2 — Real event detection + dispatch.
// All event rules default to OFF. Each subscriber turns events on per
// device, picks their own delay, and gets notified independently. Cooldown
// is fixed at 1 hour per (user, device, event) so spam isn't a concern.
// ────────────────────────────────────────────────────────────────

const COOLDOWN_MS = 60 * 60 * 1000;

const DEFAULT_DELAY_SEC = {
  level_empty: 60 * 60,       // 1 hour
  level_full: 0,              // immediate
  device_offline: 30 * 60,    // 30 min
  sensor_error: 0,            // immediate
};

// Resolve effective rule for a subscriber. Missing rule = OFF (no
// notification). Default delays apply when the user enabled the rule but
// hasn't specified a custom delay.
function resolveRule(rules, event) {
  const r = rules?.[event];
  if (!r || r.enabled !== true) return { enabled: false };
  const delaySec = typeof r.delaySec === "number" ? r.delaySec : DEFAULT_DELAY_SEC[event];
  return { enabled: true, delaySec };
}

// Friendly notification body per event type.
function notificationFor(event, deviceName, deviceCode) {
  const name = deviceName || deviceCode;
  switch (event) {
    case "level_empty":
      return { title: `${name} — Tank empty`, body: `Water level has been low for a while. Check or refill.` };
    case "level_full":
      return { title: `${name} — Tank full`, body: `Tank has reached the high threshold.` };
    case "device_offline":
      return { title: `${name} — Offline`, body: `Device has stopped reporting. Check power or WiFi.` };
    case "sensor_error":
      return { title: `${name} — Sensor fault`, body: `Sensor pattern fault detected. Check wiring.` };
    default:
      return { title: name, body: event };
  }
}

// Send to a single uid's tokens. Returns { sent, failed, cleanedInvalid }.
async function sendToUser(uid, title, body, data) {
  const tokensSnap = await db.collection("users").doc(uid).collection("fcmTokens").get();
  if (tokensSnap.empty) return { sent: 0, failed: 0, cleanedInvalid: 0 };
  const tokens = tokensSnap.docs.map((d) => d.id);
  const message = {
    data: { ...data, title, body, sentAt: String(Date.now()) },
    tokens,
  };
  const res = await messaging.sendEachForMulticast(message);
  const invalid = [];
  res.responses.forEach((r, i) => {
    if (!r.success) {
      const code = r.error?.code || "";
      if (
        code === "messaging/registration-token-not-registered" ||
        code === "messaging/invalid-registration-token"
      ) {
        invalid.push(tokens[i]);
      }
    }
  });
  await Promise.all(
    invalid.map((t) =>
      db.collection("users").doc(uid).collection("fcmTokens").doc(t).delete()
    )
  );
  return { sent: res.successCount, failed: res.failureCount, cleanedInvalid: invalid.length };
}

// Resolve the subscriber list for a device: the owner + every uid in
// subscriptions/<uid>/devices/<code>. We collectionGroup the subscriptions
// path because that's how the existing app stores subscriptions.
async function collectSubscribers(deviceCode) {
  const uids = new Set();
  // Owner from Firestore device catalog
  const devDoc = await db.collection("devices").doc(deviceCode).get();
  if (devDoc.exists) {
    const ownerUid = devDoc.data().ownerUid;
    if (ownerUid) uids.add(ownerUid);
  }
  // Subscribers — collectionGroup query on "devices" subcollections.
  const subsSnap = await db
    .collectionGroup("devices")
    .where("deviceCode", "==", deviceCode)
    .get();
  subsSnap.forEach((d) => {
    // path is users/<uid>/devices/<code> OR subscriptions/<uid>/devices/<code>
    // We only care about subscriptions/{uid}/devices.
    const parts = d.ref.path.split("/");
    if (parts[0] === "subscriptions" && parts.length === 4) uids.add(parts[1]);
  });
  return [...uids];
}

// Look up a subscriber's rule for the device.
async function readSubscriberRule(uid, deviceCode, event) {
  const subDoc = await db
    .collection("subscriptions")
    .doc(uid)
    .collection("devices")
    .doc(deviceCode)
    .get();
  const rules = subDoc.exists ? subDoc.data().notificationRules : null;
  return resolveRule(rules, event);
}

// Has the user been notified within the cooldown window?
async function inCooldown(uid, deviceCode, event) {
  const ref = db
    .collection("notificationLog")
    .doc(uid)
    .collection("events")
    .doc(`${deviceCode}_${event}`);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const last = snap.data().lastSentAt?.toMillis?.() || 0;
  return Date.now() - last < COOLDOWN_MS;
}

async function markSent(uid, deviceCode, event) {
  await db
    .collection("notificationLog")
    .doc(uid)
    .collection("events")
    .doc(`${deviceCode}_${event}`)
    .set({ lastSentAt: FieldValue.serverTimestamp() }, { merge: true });
}

// Track event state (when the condition first became true) at
// devices/<code>/eventState in Firestore. We don't write firmware-side; the
// dispatcher computes everything here.
async function readEventState(deviceCode) {
  const ref = db.collection("devices").doc(deviceCode);
  const snap = await ref.get();
  return snap.exists ? snap.data().eventState || {} : {};
}

async function writeEventState(deviceCode, patch) {
  await db
    .collection("devices")
    .doc(deviceCode)
    .set({ eventState: patch }, { merge: true });
}

// Dispatch ONE event to all eligible subscribers.
async function dispatchEvent(deviceCode, event) {
  const devDoc = await db.collection("devices").doc(deviceCode).get();
  const deviceName = devDoc.exists ? devDoc.data().deviceName : null;
  const { title, body } = notificationFor(event, deviceName, deviceCode);

  const subscribers = await collectSubscribers(deviceCode);
  const data = { type: "event", event, deviceCode };

  for (const uid of subscribers) {
    const rule = await readSubscriberRule(uid, deviceCode, event);
    if (!rule.enabled) continue;
    if (await inCooldown(uid, deviceCode, event)) continue;
    await sendToUser(uid, title, body, data);
    await markSent(uid, deviceCode, event);
  }
}

// Top-level RTDB trigger for /notify_trigger writes. Detects level_empty /
// level_full / sensor_error and tracks since-when timestamps so each
// subscriber's delay can be honored.
//
// Watches /notify_trigger (NOT /live) so this function only fires for
// devices where the admin set /config/notifyOn=true (the firmware mirror
// path). Free customers' devices never write here → zero invocations.
// See project_notifications_phase2_plan memory for the full architecture.
export const onDeviceLiveWrite = onValueWritten(
  {
    region: "asia-southeast1",
    ref: "/devices/{code}/notify_trigger",
  },
  async (event) => {
    const code = event.params.code;
    const after = event.data.after.val();
    if (!after) return;

    // notify_trigger payload from firmware is the minimal {pct, flags, ts}
    // shape — pct, NOT confirmedPct (which is the field name on /live).
    const pct = after.pct;
    const flags = after.flags || 0;
    if (typeof pct !== "number") return;

    // Resolve thresholds from the device catalog (admin sets defaults; users
    // override in their subscription).
    // For simplicity Phase 2 uses 25%/90% defaults; per-user thresholds are
    // still honored by the existing alert UI and are independent of push.
    const LOW = 25;
    const HIGH = 90;

    const state = await readEventState(code);
    const now = Date.now();
    const patch = {};

    // If sensor_error flag is set, the reported pct is derived from a
    // non-consecutive probe pattern (probe fault) and cannot be trusted
    // — do NOT fire empty/full alerts based on it. Clear any pending
    // empty/full since-timestamps so the dispatcher won't send anything
    // stale once the error clears.
    const hasError = (flags & 0x01) === 0x01;
    if (hasError) {
      if (state.emptySince) patch.emptySince = null;
      if (state.fullSince)  patch.fullSince  = null;
    } else {
      // ── level_empty
      if (pct <= LOW) {
        if (!state.emptySince) patch.emptySince = now;
      } else {
        if (state.emptySince)  patch.emptySince = null;
      }
      // ── level_full
      if (pct >= HIGH) {
        if (!state.fullSince) patch.fullSince = now;
      } else {
        if (state.fullSince)  patch.fullSince = null;
      }
    }

    // sensor_error notification intentionally NOT dispatched. Customer
    // never sees this event — the dashboard now shows the resolved level
    // (highest wet probe) instead of ERR, so a probe fault is invisible
    // to the customer. Admin / installer diagnose via the hidden debug
    // toggle on the dashboard, not push notifications.

    if (Object.keys(patch).length > 0) await writeEventState(code, patch);

    // Merge new + existing state for dispatch checks.
    const s = { ...state, ...patch };

    // Per-subscriber delay logic: we need to know how long each event has
    // been active so the dispatcher can decide whether to send. dispatchEvent
    // looks at the subscriber's delaySec and the eventState start time.

    // Helper: evaluate one event for dispatch.
    async function maybeDispatch(eventKey, since) {
      if (!since) return;
      const elapsed = now - since;
      const subscribers = await collectSubscribers(code);
      const devDoc = await db.collection("devices").doc(code).get();
      const deviceName = devDoc.exists ? devDoc.data().deviceName : null;
      const { title, body } = notificationFor(eventKey, deviceName, code);
      const data = { type: "event", event: eventKey, deviceCode: code };

      for (const uid of subscribers) {
        const rule = await readSubscriberRule(uid, code, eventKey);
        if (!rule.enabled) continue;
        if (elapsed < rule.delaySec * 1000) continue;
        if (await inCooldown(uid, code, eventKey)) continue;
        await sendToUser(uid, title, body, data);
        await markSent(uid, code, eventKey);
      }
    }

    await maybeDispatch("level_empty", s.emptySince);
    await maybeDispatch("level_full", s.fullSince);
  }
);

// Top-level RTDB trigger for /info writes. Detects device_offline by
// watching the `online` flag.
export const onDeviceInfoWrite = onValueWritten(
  {
    region: "asia-southeast1",
    ref: "/devices/{code}/info/online",
  },
  async (event) => {
    const code = event.params.code;
    const online = event.data.after.val();
    const now = Date.now();
    const state = await readEventState(code);
    const patch = {};

    if (online === false) {
      if (!state.offlineSince) patch.offlineSince = now;
    } else if (online === true) {
      if (state.offlineSince) patch.offlineSince = null;
    }

    if (Object.keys(patch).length > 0) await writeEventState(code, patch);

    const since = patch.offlineSince || state.offlineSince;
    if (!since) return;

    const elapsed = now - since;
    const subscribers = await collectSubscribers(code);
    const devDoc = await db.collection("devices").doc(code).get();
    const deviceName = devDoc.exists ? devDoc.data().deviceName : null;
    const { title, body } = notificationFor("device_offline", deviceName, code);
    const data = { type: "event", event: "device_offline", deviceCode: code };

    for (const uid of subscribers) {
      const rule = await readSubscriberRule(uid, code, "device_offline");
      if (!rule.enabled) continue;
      if (elapsed < rule.delaySec * 1000) continue;
      if (await inCooldown(uid, code, "device_offline")) continue;
      await sendToUser(uid, title, body, data);
      await markSent(uid, code, "device_offline");
    }
  }
);

// Callable: send a test FCM notification to the caller's own tokens.
// Used during Phase 1 to verify the entire pipeline works end-to-end
// (token registration → save in Firestore → Cloud Function send → browser receives).
export const sendTestNotification = onCall(
  {
    region: "asia-southeast1",
    // Allow all origins. Safe for callables because auth is enforced inside
    // the handler (req.auth must be present). Tighten later if needed.
    cors: true,
  },
  async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Login required");

  const tokensSnap = await db.collection("users").doc(uid).collection("fcmTokens").get();
  if (tokensSnap.empty) {
    throw new HttpsError("failed-precondition", "No FCM tokens registered for this user");
  }

  const tokens = tokensSnap.docs.map((d) => d.id);
  // Send DATA-ONLY message (no `notification` field). The browser SDK only
  // auto-displays when `notification` is present, which would duplicate the
  // popup our service worker / foreground listener already shows with the
  // correct branding. Keeping the title/body inside `data` lets our handlers
  // render the notification themselves with our logo.
  const message = {
    data: {
      type: "test",
      title: "SenseFlow Test",
      body: "Notifications are working — you'll get tank/valve/pump alerts here.",
      sentAt: String(Date.now()),
    },
    tokens,
  };

  const res = await messaging.sendEachForMulticast(message);

  // Clean up tokens that the FCM service has marked as invalid/unregistered
  // — happens when the user clears site data, uninstalls, or browser blacklists.
  const invalidTokens = [];
  res.responses.forEach((r, i) => {
    if (!r.success) {
      const code = r.error?.code || "";
      if (
        code === "messaging/registration-token-not-registered" ||
        code === "messaging/invalid-registration-token"
      ) {
        invalidTokens.push(tokens[i]);
      }
    }
  });
  await Promise.all(
    invalidTokens.map((t) =>
      db.collection("users").doc(uid).collection("fcmTokens").doc(t).delete()
    )
  );

  return {
    sent: res.successCount,
    failed: res.failureCount,
    cleanedInvalidTokens: invalidTokens.length,
  };
});

// Admin-only: send a test FCM notification to a SPECIFIC user's tokens.
// Used by the /admin/notifications page so a superadmin can verify a
// customer's setup without asking them to click a button themselves.
export const adminSendTestToUser = onCall(
  {
    region: "asia-southeast1",
    cors: true,
  },
  async (req) => {
    const callerUid = req.auth?.uid;
    if (!callerUid) throw new HttpsError("unauthenticated", "Login required");

    // Caller must be superadmin
    const callerDoc = await db.collection("users").doc(callerUid).get();
    if (!callerDoc.exists || callerDoc.data().role !== "superadmin") {
      throw new HttpsError("permission-denied", "Superadmin only");
    }

    const targetUid = req.data?.uid;
    if (!targetUid) throw new HttpsError("invalid-argument", "uid required");

    const tokensSnap = await db.collection("users").doc(targetUid).collection("fcmTokens").get();
    if (tokensSnap.empty) {
      throw new HttpsError("failed-precondition", "Target user has no FCM tokens registered");
    }

    const tokens = tokensSnap.docs.map((d) => d.id);
    const message = {
      data: {
        type: "admin-test",
        title: "SenseFlow — Admin Test",
        body: "An administrator sent you a test notification. If you can see this, notifications are working on this device.",
        sentAt: String(Date.now()),
      },
      tokens,
    };

    const res = await messaging.sendEachForMulticast(message);

    // Same auto-clean as sendTestNotification
    const invalidTokens = [];
    res.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error?.code || "";
        if (
          code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token"
        ) {
          invalidTokens.push(tokens[i]);
        }
      }
    });
    await Promise.all(
      invalidTokens.map((t) =>
        db.collection("users").doc(targetUid).collection("fcmTokens").doc(t).delete()
      )
    );

    return {
      sent: res.successCount,
      failed: res.failureCount,
      cleanedInvalidTokens: invalidTokens.length,
    };
  }
);

// Admin-only: permanently DELETE a user and all their traces. Wipes:
//   - Firebase Auth account (client SDK can only delete self, so this
//     requires the Admin SDK path — this is the whole reason this
//     function exists)
//   - Firestore users/<uid>
//   - Firestore users/<uid>/fcmTokens/*
//   - Firestore orgMembers/<orgId>/members/<uid> if the user was in an org
//   - Firestore subscriptions/<uid>/devices/* (their device subscriptions)
//   - RTDB /devices/<code>/subscribers/<uid> reverse-index entries for
//     every device they were subscribed to
//
// Safeguards:
//   - Caller must be superadmin
//   - Cannot delete self (would lock the caller out)
//   - Cannot delete another superadmin (prevents accidental lockout of
//     the team; downgrade the role first, then delete)
export const adminDeleteUser = onCall(
  {
    region: "asia-southeast1",
    cors: true,
  },
  async (req) => {
    const callerUid = req.auth?.uid;
    if (!callerUid) throw new HttpsError("unauthenticated", "Login required");

    const callerDoc = await db.collection("users").doc(callerUid).get();
    if (!callerDoc.exists || callerDoc.data().role !== "superadmin") {
      throw new HttpsError("permission-denied", "Superadmin only");
    }

    const targetUid = req.data?.uid;
    if (!targetUid) throw new HttpsError("invalid-argument", "uid required");
    if (targetUid === callerUid) {
      throw new HttpsError("failed-precondition", "Cannot delete your own account from here");
    }

    const targetDoc = await db.collection("users").doc(targetUid).get();
    const targetData = targetDoc.exists ? targetDoc.data() : null;
    if (targetData?.role === "superadmin") {
      throw new HttpsError("failed-precondition", "Cannot delete another superadmin — downgrade their role first");
    }

    // 1. Collect device subscriptions so we can clean the reverse index in RTDB
    const subsSnap = await db.collection("subscriptions").doc(targetUid).collection("devices").get();
    const deviceCodes = subsSnap.docs.map((d) => d.id);

    // 2. Delete each subscription doc + the corresponding deviceSubscribers reverse entry
    for (const code of deviceCodes) {
      await db.collection("subscriptions").doc(targetUid).collection("devices").doc(code).delete();
      await db.collection("deviceSubscribers").doc(code).collection("subscribers").doc(targetUid).delete();
    }
    // Also delete the parent subscriptions/<uid> doc if any fields exist on it
    try { await db.collection("subscriptions").doc(targetUid).delete(); } catch { /* no-op if absent */ }

    // 3. If the user was in an org, remove their orgMembers entry
    if (targetData?.orgId) {
      try {
        await db.collection("orgMembers").doc(targetData.orgId).collection("members").doc(targetUid).delete();
      } catch { /* no-op */ }
    }

    // 4. Wipe FCM tokens subcollection
    const tokensSnap = await db.collection("users").doc(targetUid).collection("fcmTokens").get();
    for (const t of tokensSnap.docs) await t.ref.delete();

    // 5. Delete the users/<uid> doc itself
    if (targetDoc.exists) await targetDoc.ref.delete();

    // 6. Finally, remove the Firebase Auth account. Do this LAST so we
    //    don't orphan any Firestore data if something above fails.
    try {
      await adminAuth.deleteUser(targetUid);
    } catch (err) {
      // If the auth user doesn't exist any more (already manually removed),
      // that's fine — we've cleaned the rest.
      if (err.code !== "auth/user-not-found") throw err;
    }

    return {
      ok: true,
      deletedUid: targetUid,
      deletedSubscriptions: deviceCodes.length,
      wasInOrg: !!targetData?.orgId,
    };
  }
);

// Fires after an orgDevices/<orgId>/devices/<code> doc is deleted.
// Runs the "device left the org → wipe non-owner personal subscribers"
// rule that used to live client-side in removeDeviceFromOrg. Moved here
// because org admin can't delete OTHER users' subscription rows via
// client SDK (Firestore rules block cross-user writes). Admin SDK
// bypasses those rules safely.
//
// Rule recap (see project memory: 2026-12-09):
//   - private device (accessMode = "invite" | "pin" | unset): wipe all
//     personal subs except the catalog owner's — org takeover revoked,
//     owner keeps their row.
//   - open device (accessMode = "open"): skip the wipe entirely. "Open"
//     is super-admin's explicit declaration that this tank is shared,
//     so org changes shouldn't kick anyone off.
//
// Idempotent + safe to retry: unsubscribe deletes are already idempotent.
export const onOrgDeviceRemoved = onDocumentDeleted(
  {
    region: "asia-southeast1",
    document: "orgDevices/{orgId}/devices/{deviceCode}",
  },
  async (event) => {
    const { deviceCode } = event.params;
    const catSnap = await db.collection("deviceCatalog").doc(deviceCode).get();
    if (!catSnap.exists) return;
    const cat = catSnap.data();
    const accessMode = cat.accessMode || "invite";
    if (accessMode === "open") return;

    const ownerUid = cat.ownerUid || null;
    const subsSnap = await db.collection("deviceSubscribers").doc(deviceCode).collection("subscribers").get();
    if (subsSnap.empty) return;

    const batch = db.batch();
    let batched = 0;
    for (const subDoc of subsSnap.docs) {
      const subUid = subDoc.id;
      if (ownerUid && subUid === ownerUid) continue;
      batch.delete(db.collection("subscriptions").doc(subUid).collection("devices").doc(deviceCode));
      batch.delete(db.collection("deviceSubscribers").doc(deviceCode).collection("subscribers").doc(subUid));
      batched += 2;
    }
    if (batched > 0) await batch.commit();
  }
);

// Callable: attach a device to an organisation with cross-org uniqueness
// check. Client-side guard breaks for org admins because Firestore rules
// only let them read orgDevices/<their-org>/ — scanning other orgs
// throws 'Missing or insufficient permissions'. Admin SDK bypasses that
// so the check works for any role.
//
// Caller must be:
//   - super-admin (can target any orgId), OR
//   - an orgAdmin of the target orgId (can only target their own org)
//
// Returns:
//   { ok: true } on success
//   { ok: false, reason: "already_in_other_org", currentOrg: {orgId, name} }
//   or throws HttpsError on auth/arg failure
export const addDeviceToOrgSafe = onCall(
  {
    region: "asia-southeast1",
    cors: true,
  },
  async (req) => {
    const callerUid = req.auth?.uid;
    if (!callerUid) throw new HttpsError("unauthenticated", "Login required");

    const { orgId, deviceCode, deviceName } = req.data || {};
    if (!orgId)      throw new HttpsError("invalid-argument", "orgId required");
    if (!deviceCode) throw new HttpsError("invalid-argument", "deviceCode required");

    // Caller must be super-admin OR an admin of the target org. Prevents
    // one org's admin from attaching devices to another org.
    const callerDoc = await db.collection("users").doc(callerUid).get();
    const callerData = callerDoc.exists ? callerDoc.data() : null;
    const isSuper   = callerData?.role === "superadmin";
    const isOrgAdm  = callerData?.role === "orgAdmin" && callerData?.orgId === orgId;
    if (!isSuper && !isOrgAdm) {
      throw new HttpsError("permission-denied", "Only super-admin or the target org's admin can attach devices");
    }

    // Cross-org uniqueness: scan every org's attachments. Admin SDK
    // bypasses the per-org read rule so this works uniformly.
    const orgsSnap = await db.collection("orgs").get();
    for (const orgDoc of orgsSnap.docs) {
      const otherOrgId = orgDoc.id;
      if (otherOrgId === orgId) continue;
      const attachSnap = await db.collection("orgDevices").doc(otherOrgId).collection("devices").doc(deviceCode).get();
      if (attachSnap.exists) {
        return {
          ok: false,
          reason: "already_in_other_org",
          currentOrg: { orgId: otherOrgId, name: orgDoc.data().name || otherOrgId },
        };
      }
    }

    // Safe to attach.
    await db.collection("orgDevices").doc(orgId).collection("devices").doc(deviceCode).set({
      deviceName: deviceName || deviceCode,
      addedAt: FieldValue.serverTimestamp(),
      addedBy: callerUid,
    });
    return { ok: true };
  }
);

// ─── Telegram notifications — webhook + dispatcher ──────────────────
export { telegramBotWebhook, onHistoryWriteForTelegram } from "./telegram.js";
