// Super-admin page: Telegram notifications gate + bot-token override.
//
// Three-level access control (see db.js "Telegram notifications" block
// for full story):
//   L1  THIS PAGE — grants capability per org or per individual
//   L2  /org/notifications or /profile/notifications — org admin /
//       individual picks which of their devices fire alerts
//   L3  Existing alertLowPct/alertHighPct on deviceCatalog — thresholds
//
// Bot ownership: platform default; super-admin can paste a per-org (or
// per-user) token here to override. Token is written to orgs/<orgId>
// OR users/<uid> — never exposed to any non-superadmin surface.
//
// Hard caps (enforced server-side in Cloud Functions, not here):
//   - 5 subscribers max per org / per individual
//   - 500 trigger events per org per day
//   - 15-min cooldown per (device, alertType)
//   - State-based re-arm so sustained-low = 1 message

import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  getAllOrgs, getAllUsers,
  setOrgTelegramEnabled, setOrgTelegramBotToken,
  setUserTelegramEnabled, setUserTelegramBotToken,
  getTelegramSubscribers,
} from "../../firebase/db";

function maskToken(t) {
  if (!t) return "(default platform bot)";
  // "9041438315:AAHrbpS1tjWS..." → "9041438315:AAHr…L4aI"
  if (t.length < 14) return "••••";
  const colon = t.indexOf(":");
  const head  = colon > 0 ? t.slice(0, colon + 5) : t.slice(0, 8);
  const tail  = t.slice(-4);
  return `${head}…${tail}`;
}

function PerRowControls({ row, onToggle, onEditToken, saving }) {
  const enabled = !!row.telegramNotifyEnabled;
  return (
    <div className="flex items-center gap-3 flex-wrap">
      <button
        onClick={() => onToggle(row, !enabled)}
        disabled={saving === row.id + ":enable"}
        className={`text-xs font-semibold px-3 py-1 rounded-full transition ${
          enabled
            ? "bg-emerald-100 text-emerald-800 hover:bg-emerald-200"
            : "bg-gray-200 text-gray-700 hover:bg-gray-300"
        } disabled:opacity-50`}
      >
        {saving === row.id + ":enable" ? "…" : (enabled ? "Enabled" : "Disabled")}
      </button>
      <span className="text-xs text-gray-500">
        Bot: <span className="font-mono text-gray-700">{maskToken(row.telegramBotToken)}</span>
      </span>
      <button
        onClick={() => onEditToken(row)}
        className="text-xs text-blue-600 hover:text-blue-800 underline"
      >
        {row.telegramBotToken ? "Change" : "Set custom"}
      </button>
      {row.telegramBotToken && (
        <button
          onClick={() => onEditToken(row, true /* clear */)}
          className="text-xs text-rose-600 hover:text-rose-800 underline"
        >
          Use default
        </button>
      )}
    </div>
  );
}

export default function AdminNotificationsTelegram() {
  const [orgs, setOrgs] = useState([]);
  const [users, setUsers] = useState([]);
  const [subscriberCounts, setSubscriberCounts] = useState({});   // key: "org:<id>" or "user:<uid>" -> count
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(null);                     // "<id>:<action>"
  const [search, setSearch] = useState("");

  // Token-edit modal
  const [tokenModal, setTokenModal] = useState(null);             // { scope, id, name, current }
  const [tokenInput, setTokenInput] = useState("");
  const [tokenSaving, setTokenSaving] = useState(false);
  const [tokenError, setTokenError] = useState("");

  async function load() {
    setLoading(true);
    const [o, u] = await Promise.all([getAllOrgs(), getAllUsers()]);
    setOrgs(o);
    setUsers(u);

    // Pull subscriber counts for every enabled org + enabled individual
    // to show "N/5 subscribers" in the row. Only queries enabled scopes
    // so a page load with mostly-disabled orgs stays fast.
    const counts = {};
    await Promise.all([
      ...o.filter((x) => x.telegramNotifyEnabled).map(async (x) => {
        const subs = await getTelegramSubscribers("org", x.orgId);
        counts[`org:${x.orgId}`] = subs.length;
      }),
      ...u
        .filter((x) => x.role === "individual" && x.telegramNotifyEnabled)
        .map(async (x) => {
          const subs = await getTelegramSubscribers("user", x.uid);
          counts[`user:${x.uid}`] = subs.length;
        }),
    ]);
    setSubscriberCounts(counts);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  // ── Toggle handlers ──────────────────────────────────────────────
  async function toggleOrg(org, enabled) {
    setSaving(`org:${org.orgId}:enable`);
    try {
      await setOrgTelegramEnabled(org.orgId, enabled);
      await load();
    } finally {
      setSaving(null);
    }
  }
  async function toggleUser(u, enabled) {
    setSaving(`user:${u.uid}:enable`);
    try {
      await setUserTelegramEnabled(u.uid, enabled);
      await load();
    } finally {
      setSaving(null);
    }
  }

  // ── Token editor ─────────────────────────────────────────────────
  function openTokenEditor(row, clearInstead = false) {
    if (clearInstead) {
      // Fire-and-forget clear — no modal needed, just revert to default.
      if (!confirm(`Revert ${row.name || row.email} to the default platform bot?`)) return;
      const action = row.scope === "org"
        ? setOrgTelegramBotToken(row.id, null)
        : setUserTelegramBotToken(row.id, null);
      action.then(load);
      return;
    }
    setTokenModal(row);
    setTokenInput(row.telegramBotToken || "");
    setTokenError("");
  }

  async function saveToken() {
    const t = tokenInput.trim();
    if (t && !/^\d+:[A-Za-z0-9_-]+$/.test(t)) {
      setTokenError("Bot token format looks wrong. Expected: <numeric_id>:<alphanumeric>");
      return;
    }
    setTokenSaving(true);
    setTokenError("");
    try {
      if (tokenModal.scope === "org") {
        await setOrgTelegramBotToken(tokenModal.id, t || null);
      } else {
        await setUserTelegramBotToken(tokenModal.id, t || null);
      }
      setTokenModal(null);
      setTokenInput("");
      await load();
    } catch (e) {
      setTokenError(e.message || "Save failed.");
    } finally {
      setTokenSaving(false);
    }
  }

  // ── Row shaping for render ───────────────────────────────────────
  const orgRows = useMemo(() => {
    return orgs
      .map((o) => ({
        scope: "org", id: o.orgId, name: o.name,
        telegramNotifyEnabled: !!o.telegramNotifyEnabled,
        telegramBotToken:      o.telegramBotToken || null,
        subscribers:           subscriberCounts[`org:${o.orgId}`] ?? 0,
      }))
      .filter((r) => !search || r.name?.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [orgs, subscriberCounts, search]);

  const indivRows = useMemo(() => {
    return users
      .filter((u) => u.role === "individual")
      .map((u) => ({
        scope: "user", id: u.uid, name: u.displayName, email: u.email,
        telegramNotifyEnabled: !!u.telegramNotifyEnabled,
        telegramBotToken:      u.telegramBotToken || null,
        subscribers:           subscriberCounts[`user:${u.uid}`] ?? 0,
      }))
      .filter((r) => !search ||
        (r.name  || "").toLowerCase().includes(search.toLowerCase()) ||
        (r.email || "").toLowerCase().includes(search.toLowerCase())
      )
      .sort((a, b) => (a.name || a.email || "").localeCompare(b.name || b.email || ""));
  }, [users, subscriberCounts, search]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
            Telegram notifications
            <span className="text-xs font-medium bg-amber-100 text-amber-800 border border-amber-200 rounded-full px-2 py-0.5">Admin</span>
          </h1>
          <p className="text-sm text-gray-600 mt-1 max-w-3xl">
            Grant Telegram alerting capability per organisation or per individual user. Default bot is{" "}
            <span className="font-mono">@Senseflow_alerts_bot</span>. You can override with a custom bot token per row.
          </p>
        </div>
        <div className="flex gap-2">
          <Link to="/admin/notifications" className="text-sm text-blue-600 hover:text-blue-800 underline">
            ← Web push notifications
          </Link>
          <button
            onClick={load}
            disabled={loading}
            className="bg-gray-100 hover:bg-gray-200 text-sm px-3 py-1.5 rounded-lg font-medium disabled:opacity-50"
          >
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>
      </div>

      {/* Context tiles — the hard-coded caps, for operator reference */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Subscribers per scope", value: "5 max" },
          { label: "Daily trigger cap",     value: "500 / org" },
          { label: "Per-tank cooldown",     value: "15 min" },
          { label: "Re-arm behaviour",      value: "State-based" },
        ].map((t) => (
          <div key={t.label} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
            <div className="text-xs text-gray-500">{t.label}</div>
            <div className="text-sm font-semibold text-gray-900 tabular-nums">{t.value}</div>
          </div>
        ))}
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <input
          type="text"
          placeholder="Search org / user name / email"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm mb-4"
        />

        {/* Orgs section */}
        <section className="mb-6">
          <h2 className="text-sm font-semibold text-gray-900 mb-2">
            Organisations ({orgRows.length})
          </h2>
          {loading ? (
            <p className="text-sm text-gray-500">Loading…</p>
          ) : orgRows.length === 0 ? (
            <p className="text-sm text-gray-500">No organisations match the search.</p>
          ) : (
            <div className="space-y-2">
              {orgRows.map((r) => (
                <div key={r.id} className="rounded-lg border border-gray-200 bg-white p-3 flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-sm text-gray-900">{r.name || r.id}</div>
                    <div className="text-xs text-gray-500">
                      {r.telegramNotifyEnabled
                        ? <>Subscribers: <span className="font-medium">{r.subscribers}/5</span></>
                        : <span className="text-gray-400">Disabled</span>
                      }
                    </div>
                  </div>
                  <PerRowControls
                    row={r}
                    saving={saving}
                    onToggle={() => toggleOrg({ orgId: r.id }, !r.telegramNotifyEnabled)}
                    onEditToken={openTokenEditor}
                  />
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Individuals section */}
        <section>
          <h2 className="text-sm font-semibold text-gray-900 mb-2">
            Individual users ({indivRows.length})
          </h2>
          {loading ? (
            <p className="text-sm text-gray-500">Loading…</p>
          ) : indivRows.length === 0 ? (
            <p className="text-sm text-gray-500">No individual users match the search.</p>
          ) : (
            <div className="space-y-2">
              {indivRows.map((r) => (
                <div key={r.id} className="rounded-lg border border-gray-200 bg-white p-3 flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-sm text-gray-900">{r.name || "—"}</div>
                    <div className="text-xs text-gray-500">{r.email}</div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      {r.telegramNotifyEnabled
                        ? <>Subscribers: <span className="font-medium">{r.subscribers}/5</span></>
                        : <span className="text-gray-400">Disabled</span>
                      }
                    </div>
                  </div>
                  <PerRowControls
                    row={r}
                    saving={saving}
                    onToggle={() => toggleUser({ uid: r.id }, !r.telegramNotifyEnabled)}
                    onEditToken={openTokenEditor}
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Token editor modal */}
      {tokenModal && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => !tokenSaving && setTokenModal(null)}
        >
          <div className="bg-white rounded-xl p-5 w-full max-w-lg" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">Custom bot token</h3>
            <p className="text-xs text-gray-500 mb-3">
              {tokenModal.scope === "org" ? "Organisation" : "Individual user"}:{" "}
              <span className="font-semibold text-gray-700">{tokenModal.name || tokenModal.email || tokenModal.id}</span>
            </p>

            <p className="text-sm text-gray-700 mb-2">
              Paste a Telegram bot token to use instead of the default platform bot. Get one by chatting with{" "}
              <span className="font-mono">@BotFather</span> on Telegram and sending <span className="font-mono">/newbot</span>.
            </p>

            <input
              type="text"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="e.g. 9041438315:AAHrbpS1tjWSaFE-..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-mono mb-2"
              disabled={tokenSaving}
            />
            <p className="text-xs text-gray-500 mb-2">
              Leave blank + click Save to revert to the default platform bot.
            </p>

            {tokenError && (
              <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1 mb-3">{tokenError}</p>
            )}

            <div className="flex gap-2 mt-3">
              <button
                onClick={() => setTokenModal(null)}
                disabled={tokenSaving}
                className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={saveToken}
                disabled={tokenSaving}
                className="flex-1 py-2 bg-blue-600 text-white rounded text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
              >
                {tokenSaving ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
