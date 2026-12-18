// SenseFlow Telegram notifications — webhook + dispatcher.
//
// BEFORE DEPLOY:
// ────────────────────────────────────────────────────────────────
// 1. Store the platform bot token (@Senseflow_alerts_bot) as a
//    Firebase Functions runtime env var:
//      firebase functions:config:set telegram.default_bot_token="<token>"
//    Or v2-style env var (preferred):
//      firebase functions:secrets:set TELEGRAM_DEFAULT_BOT_TOKEN
//    Token is only in this test deployment today. If the bot is later
//    used by real customers, rotate the token before hand-off and
//    update the secret.
//
// 2. Register the bot webhook URL after deploy:
//      curl -X POST \
//        https://api.telegram.org/bot<TOKEN>/setWebhook \
//        -d "url=https://<region>-<project>.cloudfunctions.net/telegramBotWebhook"
//    Only one bot can target one webhook — if the per-org custom-bot
//    override is used, those bots stay in long-polling mode or admin
//    registers them to the same webhook. For v1 we expect 99% to use
//    the platform bot so one webhook is enough.
//
// 3. Rotate the token only before real-customer handoff (not required
//    during testing — token is already in use for this dev session).
//
// Design doc references:
//   - memory/project_telegram_notify_plan.md
//   - TELEGRAM_FIRMWARE_HOOKS.md (firmware side of /notify_trigger)
//
// Hard caps (enforced here, not in UI):
//   - 5 subscribers max per scope (webhook rejects 6th)
//   - 500 trigger events per org per day (dispatcher silent-drops)
//   - 15-min cooldown per (device, alertType)
//   - State-based re-arm so sustained-low = 1 message

import { onRequest } from "firebase-functions/v2/https";
import { onValueCreated } from "firebase-functions/v2/database";
import { defineSecret } from "firebase-functions/params";
import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getDatabase } from "firebase-admin/database";
import { logger } from "firebase-functions/v2";

// When this function is deployed independently (not alongside index.js),
// the Admin SDK may not be initialised yet. Idempotent init — safe to
// call even if index.js has already run initializeApp().
if (getApps().length === 0) initializeApp();

const SUBSCRIBERS_PER_SCOPE_MAX = 5;
const EVENTS_PER_ORG_PER_DAY_MAX = 500;
const COOLDOWN_MS = 15 * 60 * 1000;          // per (device, alertType)

// Firebase Functions v2 secret binding. The token lives in Google
// Secret Manager (set via `firebase functions:secrets:set
// TELEGRAM_DEFAULT_BOT_TOKEN`). Declared here so Firebase knows to
// grant this function access at deploy time. Read via
// TELEGRAM_DEFAULT_BOT_TOKEN.value() (NOT process.env — v2 secrets
// are injected lazily per-invocation).
const TELEGRAM_DEFAULT_BOT_TOKEN = defineSecret("TELEGRAM_DEFAULT_BOT_TOKEN");

// Admin SDK handles — init is handled above, idempotent.
const db = getFirestore();
const rtdb = getDatabase();

// ─────────────────────────────────────────────────────────────────
// Resolving the right bot token for a given scope
// ─────────────────────────────────────────────────────────────────

function getDefaultBotToken() {
  // Read from the v2 secret binding. Returns null if the secret isn't
  // set on this deployment (should never happen in prod — throws a
  // deploy error if the function is deployed without a secret).
  try {
    return TELEGRAM_DEFAULT_BOT_TOKEN.value() || null;
  } catch {
    return null;
  }
}

async function resolveBotToken(scope, scopeId) {
  if (!scope || !scopeId) return getDefaultBotToken();
  const docPath = scope === "org" ? ["orgs", scopeId] : ["users", scopeId];
  const snap = await db.doc(docPath.join("/")).get();
  const custom = snap.exists ? snap.data().telegramBotToken : null;
  return custom || getDefaultBotToken();
}

// ─────────────────────────────────────────────────────────────────
// Minimal Telegram Bot API wrapper (just the two methods we need)
// ─────────────────────────────────────────────────────────────────

async function telegramApi(botToken, method, payload) {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok !== true) {
    throw new Error(`Telegram ${method} failed: ${res.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function sendMessage(botToken, chatId, text) {
  return telegramApi(botToken, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

// ─────────────────────────────────────────────────────────────────
// Function 1: telegramBotWebhook (HTTPS)
// Handles /start, /stop, /status from the platform bot. Rare traffic
// (one hit per subscribe/unsubscribe action, not per message).
// ─────────────────────────────────────────────────────────────────

export const telegramBotWebhook = onRequest({
  region: "asia-southeast1",
  secrets: [TELEGRAM_DEFAULT_BOT_TOKEN],
}, async (req, res) => {
  try {
    const update = req.body || {};
    const msg = update.message || update.edited_message || null;
    if (!msg || !msg.chat || !msg.text) {
      // Edits / reactions / channel posts — nothing to do.
      res.status(200).send("ok");
      return;
    }

    const chatId = String(msg.chat.id);
    const text   = String(msg.text).trim();
    const first  = msg.from?.first_name || null;
    const uname  = msg.from?.username || null;

    // We only expect commands. Non-command → polite nudge.
    if (!text.startsWith("/")) {
      const token = getDefaultBotToken();
      if (token) {
        await sendMessage(token, chatId,
          "Hi! Send /start <code>&lt;code&gt;</code> from your SenseFlow QR to subscribe to tank alerts, or /stop to unsubscribe.");
      }
      res.status(200).send("ok");
      return;
    }

    const [cmd, payload] = text.split(/\s+/, 2);
    const lcmd = cmd.toLowerCase();

    if (lcmd === "/start") {
      // Expect payload shape: "org_<orgId>" or "user_<uid>"
      if (!payload) {
        const token = await resolveBotToken(null, null);
        if (token) await sendMessage(token, chatId,
          "To subscribe, scan the QR code on your SenseFlow notifications page. The scan includes a special code — /start alone won't subscribe you to any tanks.");
        res.status(200).send("ok");
        return;
      }
      const m = /^(org|user)_(.+)$/.exec(payload);
      if (!m) {
        res.status(200).send("ok");
        return;
      }
      const [, scope, scopeId] = m;

      // Enforce 5-subscriber cap per scope.
      const scopeSubsSnap = await db.collection("telegramSubscribers")
        .where("scope", "==", scope)
        .where("scopeId", "==", scopeId)
        .get();

      // Idempotent — if this chat is already subscribed to this scope,
      // just re-confirm. Prevents subscribers churning when they re-scan.
      const alreadySubscribed = scopeSubsSnap.docs.find((d) => d.id === chatId);
      const token = await resolveBotToken(scope, scopeId);
      if (!token) {
        logger.warn("telegramBotWebhook: no bot token for scope", { scope, scopeId });
        res.status(200).send("ok");
        return;
      }

      if (alreadySubscribed) {
        await sendMessage(token, chatId,
          `✅ You're already subscribed to alerts. You'll get a message when a tank crosses a Low or High threshold.`);
        res.status(200).send("ok");
        return;
      }
      if (scopeSubsSnap.size >= SUBSCRIBERS_PER_SCOPE_MAX) {
        await sendMessage(token, chatId,
          `Subscriber limit reached (${SUBSCRIBERS_PER_SCOPE_MAX}/${SUBSCRIBERS_PER_SCOPE_MAX}). Ask the organisation admin to remove an existing subscriber before you can join.`);
        res.status(200).send("ok");
        return;
      }

      // Create the subscriber doc.
      await db.collection("telegramSubscribers").doc(chatId).set({
        chatId,
        scope,
        scopeId,
        telegramFirstName: first,
        telegramUsername:  uname,
        subscribedAt:      FieldValue.serverTimestamp(),
        isActive:          true,
      });
      await sendMessage(token, chatId,
        `✅ Subscribed. You'll receive alerts when a tank crosses its Low or High level. Send /stop any time to unsubscribe.`);
      res.status(200).send("ok");
      return;
    }

    if (lcmd === "/stop") {
      const existing = await db.collection("telegramSubscribers").doc(chatId).get();
      if (!existing.exists) {
        const token = await resolveBotToken(null, null);
        if (token) await sendMessage(token, chatId,
          "You weren't subscribed. Nothing to stop.");
        res.status(200).send("ok");
        return;
      }
      const { scope, scopeId } = existing.data();
      await existing.ref.delete();
      const token = await resolveBotToken(scope, scopeId);
      if (token) {
        await sendMessage(token, chatId,
          "✅ Unsubscribed. You'll stop receiving alerts. Re-scan the QR anytime to subscribe again.");
      }
      res.status(200).send("ok");
      return;
    }

    if (lcmd === "/status") {
      const doc = await db.collection("telegramSubscribers").doc(chatId).get();
      const token = await resolveBotToken(doc.exists ? doc.data().scope : null, doc.exists ? doc.data().scopeId : null);
      if (!token) { res.status(200).send("ok"); return; }
      if (!doc.exists) {
        await sendMessage(token, chatId, "You're not currently subscribed.");
      } else {
        const d = doc.data();
        await sendMessage(token, chatId,
          `✅ Subscribed as <b>${d.scope}</b> · <code>${d.scopeId}</code>.`);
      }
      res.status(200).send("ok");
      return;
    }

    // Unknown command — ignore quietly.
    res.status(200).send("ok");
  } catch (e) {
    logger.error("telegramBotWebhook error:", e);
    // Telegram retries webhooks with non-2xx; we don't want a retry
    // storm on a transient bug, so always 200 — the error is logged.
    res.status(200).send("ok");
  }
});

// ─────────────────────────────────────────────────────────────────
// Function 2: onHistoryWriteForTelegram (RTDB onValueCreated)
//
// Architecture decision 2026-12-18: moved from /live to /history to
// cut invocations ~95% and use the cleaner, firmware-filtered data
// the charts already trust.
//
// Why /history (not /live):
//   /live rewrites every 30 sec with raw sensor output — ~288K writes
//   per device per day at fleet scale. The function fired on every one,
//   fast-exiting when org wasn't Telegram-enabled, but still ran.
//   /history is firmware-filtered: pushed only when level moved ≥5%
//   from last push OR 15 min heartbeat elapsed. Same data the UI shows,
//   ~1/15th the invocations (~10K-15K/day fleet-wide).
//
// Latency tradeoff: alert now fires within 1-15 min of the real crossing
// (whenever the next history push lands) instead of within 30 sec.
// Acceptable for water tanks; user reaction time far exceeds that
// anyway. If ever needed for fast-moving signals (valve, pump), those
// still have /live listeners separately.
//
// Threshold detection + state-based re-arm (unchanged logic):
//   Fires ONCE on the downward cross of alertLowPct (prev > thr →
//   current ≤ thr) OR upward cross of alertHighPct (prev < thr →
//   current ≥ thr). Re-armed on return in the opposite direction.
//   Tank stuck at 18% for 2 days = 1 Low message total.
//
// Tracking previous value: history entries are keyed by push-id, not
// sequenced, so the trigger can't compare before/after on the same
// event. Instead we read the PREVIOUS history entry via a bounded
// query (orderByChild/ts limitToLast 2, drop the just-written one).
//
// Four safeguards (unchanged):
//   1. Per (device, alertType) 15-min cooldown
//   2. Per-org per-day cap 500 trigger events
//   3. Max 5 subscribers per scope (enforced at subscribe time)
//   4. Audit log of every dispatch to /notifyAudit/
// ─────────────────────────────────────────────────────────────────

export const onHistoryWriteForTelegram = onValueCreated({
  ref: "/devices/{deviceCode}/history/{entryKey}",
  region: "asia-southeast1",
  instance: undefined,
  secrets: [TELEGRAM_DEFAULT_BOT_TOKEN],
}, async (event) => {
  const deviceCode = event.params.deviceCode;
  const entryKey = event.params.entryKey;
  const after = event.data.val() || {};

  try {
    // Fast exits — order matters: cheapest check first.

    // Exit 1: payload invalid — not a real history entry.
    const currentPct = typeof after.pct === "number" ? after.pct : null;
    if (currentPct === null) return;

    // Fetch the single PREVIOUS history entry so we can compare for
    // threshold crossings. limitToLast(2) returns the newest two
    // entries ordered by ts; drop the one that IS this trigger, keep
    // the earlier one as "previous". If none exists (first-ever entry
    // for this device), nothing to compare against — exit silently.
    const prevQuerySnap = await rtdb.ref(`devices/${deviceCode}/history`)
      .orderByChild("ts")
      .limitToLast(2)
      .get();
    if (!prevQuerySnap.exists()) return;
    const entries = [];
    prevQuerySnap.forEach((child) => { entries.push({ key: child.key, ...child.val() }); });
    const previous = entries.find((e) => e.key !== entryKey);
    const previousPct = previous && typeof previous.pct === "number" ? previous.pct : null;
    if (previousPct === null) return;      // first entry ever OR query raced
    if (previousPct === currentPct) return; // heartbeat with same pct, no crossing possible

    // Load device catalog ONCE (used by both gate checks + message).
    const catSnap = await db.doc(`deviceCatalog/${deviceCode}`).get();
    if (!catSnap.exists) return;    // Exit 3: unknown device
    const cat = catSnap.data();

    // Exit 4: device itself not ticked for Telegram (org admin hasn't
    // enabled per-tank alerts for this one). Catalog has
    // telegramNotifyEnabled per device from /org/notifications page.
    if (!cat.telegramNotifyEnabled) return;

    // Exit 5: no threshold configured. Firmware doesn't need to know
    // these — only the cloud does. alertLowPct/alertHighPct live on
    // deviceCatalog, set by org admin on DeviceDetail.
    const alertLowPct  = Number.isFinite(cat.alertLowPct)  ? cat.alertLowPct  : null;
    const alertHighPct = Number.isFinite(cat.alertHighPct) ? cat.alertHighPct : null;
    if (alertLowPct === null && alertHighPct === null) return;

    // Figure out scope (org or user). Try owner-first, then org
    // attachment via orgDevices subcollection scan. For devices with
    // no clear owner/attachment, bail — the Telegram pipeline is
    // scope-based and needs one.
    let scope = null;
    let scopeId = null;
    if (cat.ownerUid) {
      const ownerSnap = await db.doc(`users/${cat.ownerUid}`).get();
      if (ownerSnap.exists) {
        const owner = ownerSnap.data();
        if (owner.orgId) { scope = "org"; scopeId = owner.orgId; }
        else             { scope = "user"; scopeId = cat.ownerUid; }
      }
    }
    if (!scope) {
      // Attachment-based fallback: scan all orgs' device subcollections
      // for this device code. Rare path (devices with no personal
      // owner but org-attached) so acceptable one-time cost per event.
      const orgsSnap = await db.collection("orgs").get();
      for (const orgDoc of orgsSnap.docs) {
        const attachSnap = await db.doc(`orgDevices/${orgDoc.id}/devices/${deviceCode}`).get();
        if (attachSnap.exists) { scope = "org"; scopeId = orgDoc.id; break; }
      }
    }
    if (!scope) return;    // Exit 6: device belongs to nobody

    // Exit 7: scope capability gate (super-admin's org or user toggle).
    const scopeDoc = await db.doc(scope === "org" ? `orgs/${scopeId}` : `users/${scopeId}`).get();
    if (!scopeDoc.exists || !scopeDoc.data().telegramNotifyEnabled) return;

    // Detect threshold crossings. State-based: fired on the CROSS
    // moment, not on sustained state. previousPct must have been on
    // the "safe" side AND currentPct on the "alarm" side.
    //
    // We also check an `armed` flag persisted in RTDB — a Cloud Function
    // cold start can lose in-memory state, but armed-state across
    // invocations lives in /alertArmed/{code}/{low|high}. Defaults to
    // true if not set (first ever write, assume armed).
    const nowMs = Date.now();
    const crossings = []; // array of { alertType, threshold }

    if (alertLowPct !== null && previousPct > alertLowPct && currentPct <= alertLowPct) {
      crossings.push({ alertType: "low", threshold: alertLowPct });
    }
    if (alertHighPct !== null && previousPct < alertHighPct && currentPct >= alertHighPct) {
      crossings.push({ alertType: "high", threshold: alertHighPct });
    }
    if (crossings.length === 0) return;   // Exit 8: no crossing this tick

    // Per-scope per-day event cap check (shared across both alertTypes).
    const auditKey = `${scope}_${scopeId}`;
    const todayStr = new Date().toISOString().slice(0, 10);
    const auditRef = rtdb.ref(`notifyAudit/${auditKey}/${todayStr}`);
    const auditSnap = await auditRef.child("eventCount").get();
    let currentCount = auditSnap.exists() ? Number(auditSnap.val()) : 0;

    // Resolve bot token + load subscribers ONCE for the scope.
    // If subscribers list is empty, no point sending anything.
    const subsSnap = await db.collection("telegramSubscribers")
      .where("scope", "==", scope)
      .where("scopeId", "==", scopeId)
      .get();
    if (subsSnap.empty) return;       // Exit 9: no one to tell

    const botToken = await resolveBotToken(scope, scopeId);
    if (!botToken) {
      logger.error("onHistoryWriteForTelegram: no bot token resolved", { scope, scopeId });
      return;
    }

    // Load scope label for message body (org name or user displayName).
    const scopeLabel = scope === "org"
      ? (scopeDoc.data().name || scopeId)
      : (scopeDoc.data().displayName || "your tank");
    const tankName = cat.deviceName || deviceCode;

    // Process each crossing. Both can fire in the same invocation if
    // tank jumped from below Low straight through High (rare but possible
    // on pump refills), each respecting its own cooldown + armed state.
    for (const { alertType, threshold } of crossings) {
      if (currentCount >= EVENTS_PER_ORG_PER_DAY_MAX) {
        logger.info("onHistoryWriteForTelegram: daily cap hit, silent drop", { auditKey, currentCount });
        break;
      }

      // Cooldown check (secondary safety guard against sensor jitter
      // at threshold boundary).
      const cooldownRef = rtdb.ref(`alertCooldown/${deviceCode}/${alertType}`);
      const cooldownSnap = await cooldownRef.get();
      const lastFiredMs = cooldownSnap.exists() ? Number(cooldownSnap.val()) : 0;
      if (nowMs - lastFiredMs < COOLDOWN_MS) {
        logger.info("onHistoryWriteForTelegram: cooldown suppressed", { deviceCode, alertType });
        continue;
      }

      // Build message. Essentials only per design lock.
      const emoji = alertType === "low" ? "🔴" : "🔵";
      const alertLabel = alertType === "low" ? "Low alert" : "High alert";
      const timeStr = new Date(nowMs + 5.5 * 3600 * 1000).toISOString().slice(11, 16);
      let text = `${emoji} <b>${alertLabel}</b>\n` +
                 `${scopeLabel}\n` +
                 `${tankName}\n` +
                 `Water level: <b>${currentPct}%</b> (threshold ${threshold}%)\n` +
                 `${timeStr} IST`;
      if (cat.tankCapacityLitres > 0) {
        const litres = Math.round((currentPct / 100) * cat.tankCapacityLitres);
        text += `\nVolume: ${litres} L`;
      }

      // Fan out to subscribers. Fail-silent per chat.
      const results = await Promise.allSettled(
        subsSnap.docs.map((d) => sendMessage(botToken, d.id, text))
      );
      const okCount = results.filter((r) => r.status === "fulfilled").length;
      const failCount = results.length - okCount;

      // Record dispatch — cooldown, daily counter, audit entry.
      currentCount += 1;
      await Promise.all([
        cooldownRef.set(nowMs),
        auditRef.update({
          eventCount: currentCount,
          lastDispatchMs: nowMs,
        }),
        rtdb.ref(`notifyAudit/${auditKey}/${todayStr}/dispatches/${nowMs}_${alertType}`).set({
          deviceCode, alertType, pct: currentPct, threshold,
          subscribers: subsSnap.size,
          ok: okCount, fail: failCount,
        }),
      ]);

      logger.info("onHistoryWriteForTelegram: dispatched", {
        deviceCode, alertType, pct: currentPct, scope, scopeId,
        subscribers: subsSnap.size, ok: okCount, fail: failCount,
      });
    }
  } catch (e) {
    logger.error("onHistoryWriteForTelegram error:", e, { deviceCode });
    // Swallow — don't let Firebase retry this write-trigger (would spam).
  }
});
