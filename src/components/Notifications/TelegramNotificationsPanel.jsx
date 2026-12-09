// Shared panel used by both /org/notifications and /profile/notifications.
// Scope-agnostic: takes scope ("org" | "user") + scopeId + the list of
// devices the current user controls. Renders QR + subscriber list +
// per-device checkbox table + a layman info box.
//
// The QR / deep link encodes the scope so the bot knows how to attribute
// a new subscriber:
//   t.me/<bot>?start=org_<orgId>   OR
//   t.me/<bot>?start=user_<uid>
//
// Bot username can be overridden per org/user by super-admin; we accept
// it as a prop so the correct bot handle is shown. If not overridden,
// falls back to the platform default.

import { useEffect, useMemo, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import {
  getTelegramSubscribers, removeTelegramSubscriber,
  setDeviceTelegramEnabled,
} from "../../firebase/db";

const DEFAULT_BOT_USERNAME = "Senseflow_alerts_bot";

function fmtSubscribedAt(ts) {
  if (!ts) return "—";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  if (isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export default function TelegramNotificationsPanel({
  scope,                 // "org" | "user"
  scopeId,               // orgId | uid
  scopeLabel,            // "Kalpataru Radiance" | "My home"  — shown in the subscriber link preview
  devices,               // array of { deviceCode, deviceName, tankCapacityLitres, alertLowPct, alertHighPct, telegramNotifyEnabled }
  botUsername,           // override from super-admin; falls back to default
  onDeviceToggleCommit,  // called after successful per-device checkbox toggle, parent can refresh
}) {
  const bot = (botUsername || DEFAULT_BOT_USERNAME).replace(/^@/, "");
  const deepLink = `https://t.me/${bot}?start=${scope}_${scopeId}`;

  const [subscribers, setSubscribers] = useState([]);
  const [subsLoading, setSubsLoading] = useState(true);
  const [subsError, setSubsError] = useState("");
  const [removingId, setRemovingId] = useState(null);
  const [deviceSaving, setDeviceSaving] = useState(null); // deviceCode currently flipping
  const [copyNote, setCopyNote] = useState("");

  async function loadSubscribers() {
    if (!scopeId) return;
    setSubsLoading(true);
    setSubsError("");
    try {
      const s = await getTelegramSubscribers(scope, scopeId);
      setSubscribers(s);
    } catch (e) {
      setSubsError(e.message || "Could not load subscribers.");
    } finally {
      setSubsLoading(false);
    }
  }
  useEffect(() => { loadSubscribers(); /* eslint-disable-next-line */ }, [scope, scopeId]);

  async function handleRemove(sub) {
    const label = sub.telegramFirstName || sub.telegramUsername || `chat ${sub.chatId}`;
    if (!confirm(`Remove ${label} from alerts?\n\nThey will silently stop receiving messages. If they re-scan the QR they can subscribe again.`)) return;
    setRemovingId(sub.chatId);
    try {
      await removeTelegramSubscriber(sub.chatId);
      await loadSubscribers();
    } finally {
      setRemovingId(null);
    }
  }

  async function handleDeviceToggle(d) {
    const next = !d.telegramNotifyEnabled;
    setDeviceSaving(d.deviceCode);
    try {
      await setDeviceTelegramEnabled(d.deviceCode, next);
      if (onDeviceToggleCommit) await onDeviceToggleCommit();
    } finally {
      setDeviceSaving(null);
    }
  }

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(deepLink);
      setCopyNote("Link copied to clipboard.");
      setTimeout(() => setCopyNote(""), 2500);
    } catch {
      setCopyNote("Couldn't copy — select the link manually.");
      setTimeout(() => setCopyNote(""), 3000);
    }
  };

  // Devices lacking BOTH alert thresholds can still be ticked but will
  // never fire — flag that explicitly so the admin doesn't tick 20
  // tanks and wonder why nothing arrives.
  const annotatedDevices = useMemo(() => devices.map((d) => {
    const hasLow  = Number.isFinite(d.alertLowPct)  && d.alertLowPct  !== null;
    const hasHigh = Number.isFinite(d.alertHighPct) && d.alertHighPct !== null;
    return {
      ...d,
      _hasAnyThreshold: hasLow || hasHigh,
      _thresholdLabel: !hasLow && !hasHigh
        ? "no alert thresholds set"
        : [
            hasLow  ? `Low ≤ ${d.alertLowPct}%`  : null,
            hasHigh ? `High ≥ ${d.alertHighPct}%` : null,
          ].filter(Boolean).join(" · "),
    };
  }), [devices]);

  const atCap = subscribers.length >= 5;

  return (
    <div className="space-y-6">
      {/* How-it-works */}
      <section className="rounded-lg border border-blue-200 bg-blue-50 p-4">
        <h3 className="text-sm font-semibold text-blue-900 mb-1">How your alerts work</h3>
        <ul className="text-sm text-blue-900 space-y-1 list-disc list-inside">
          <li>You get a Telegram message when a tank crosses its Low or High level.</li>
          <li>The same alert won't repeat until the tank returns to normal and crosses again.</li>
          <li>Up to <strong>5 people</strong> can subscribe to alerts here.</li>
          <li>Up to <strong>500 alerts per day</strong> across all your tanks. Enough for any real-world use.</li>
        </ul>
      </section>

      {/* QR + link */}
      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <h3 className="text-sm font-semibold text-gray-900 mb-2">Subscribe to alerts</h3>
        <div className="grid grid-cols-1 md:grid-cols-[180px_1fr] gap-4">
          <div className="flex items-start justify-center">
            <div className="rounded-lg border border-gray-200 bg-white p-2">
              <QRCodeSVG value={deepLink} size={160} level="M" />
            </div>
          </div>
          <div className="space-y-3">
            <p className="text-sm text-gray-700">
              Scan this QR with your phone. Telegram will open and let you tap <strong>Start</strong> to subscribe.
            </p>
            <div>
              <div className="text-xs text-gray-500 mb-1">Or share this link:</div>
              <div className="flex items-center gap-2 flex-wrap">
                <code className="text-xs bg-gray-50 border border-gray-200 rounded px-2 py-1 break-all flex-1">
                  {deepLink}
                </code>
                <button
                  onClick={copyLink}
                  className="text-xs rounded border border-gray-300 bg-white px-2 py-1 text-gray-700 hover:bg-gray-50"
                >
                  Copy
                </button>
              </div>
              {copyNote && <p className="text-xs text-emerald-700 mt-1">{copyNote}</p>}
            </div>
            <p className="text-xs text-gray-500">
              {scopeLabel ? `Subscribers will receive alerts for ${scopeLabel}'s tanks you've ticked below.` : "Subscribers will receive alerts for the tanks you've ticked below."}
            </p>
          </div>
        </div>
      </section>

      {/* Subscribers list */}
      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold text-gray-900">
            Subscribers <span className="text-gray-500 font-normal">({subscribers.length}/5)</span>
          </h3>
          {atCap && (
            <span className="text-xs bg-amber-100 text-amber-800 border border-amber-200 rounded-full px-2 py-0.5">
              Subscriber limit reached — new scans will be declined
            </span>
          )}
        </div>
        {subsLoading ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : subsError ? (
          <p className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1">{subsError}</p>
        ) : subscribers.length === 0 ? (
          <p className="text-sm text-gray-500">No subscribers yet. Share the QR above to add one.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {subscribers.map((s) => (
              <li key={s.chatId} className="py-2 flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-gray-900 truncate">
                    {s.telegramFirstName || "(no name)"}
                    {s.telegramUsername && (
                      <span className="ml-2 text-xs text-gray-500">@{s.telegramUsername.replace(/^@/, "")}</span>
                    )}
                  </div>
                  <div className="text-xs text-gray-500">
                    Subscribed {fmtSubscribedAt(s.subscribedAt)}
                  </div>
                </div>
                <button
                  onClick={() => handleRemove(s)}
                  disabled={removingId === s.chatId}
                  className="text-xs text-rose-600 hover:text-rose-800 underline disabled:opacity-50"
                >
                  {removingId === s.chatId ? "Removing…" : "Remove"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Per-device toggles */}
      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <h3 className="text-sm font-semibold text-gray-900 mb-2">Alerts per tank</h3>
        <p className="text-xs text-gray-600 mb-3">
          Tick the tanks you want alerts for. Alerts fire when the tank's Low or High level is crossed. Thresholds are set on each tank's detail page.
        </p>
        {devices.length === 0 ? (
          <p className="text-sm text-gray-500">No tanks available.</p>
        ) : (
          <div className="divide-y divide-gray-100">
            {annotatedDevices.map((d) => (
              <label
                key={d.deviceCode}
                className="flex items-start gap-3 py-2 cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={!!d.telegramNotifyEnabled}
                  onChange={() => handleDeviceToggle(d)}
                  disabled={deviceSaving === d.deviceCode}
                  className="mt-0.5"
                />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-gray-900 truncate">
                    {d.deviceName || d.deviceCode}
                  </div>
                  <div className="text-xs text-gray-500">
                    {d._hasAnyThreshold
                      ? d._thresholdLabel
                      : <span className="text-amber-700">⚠ {d._thresholdLabel} — tick won't send until you set Low/High on the tank's detail page</span>
                    }
                  </div>
                </div>
                {deviceSaving === d.deviceCode && (
                  <span className="text-xs text-gray-500">…</span>
                )}
              </label>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
