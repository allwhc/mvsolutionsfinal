// Org admin lands here when super-admin has granted them Telegram
// alerting capability. Shows: QR + subscriber list + per-device opt-in.
// All the UI lives in the shared TelegramNotificationsPanel; this page
// is just the scope wrapper (org) + the "feature disabled" gate.

import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { getOrg, getOrgDevices, getDevice } from "../../firebase/db";
import TelegramNotificationsPanel from "../../components/Notifications/TelegramNotificationsPanel";

export default function OrgNotifications() {
  const { userData, isOrgAdmin, isSuperAdmin } = useAuth();
  const orgId = userData?.orgId || null;

  const [org, setOrg] = useState(null);
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);

  async function load() {
    if (!orgId) { setLoading(false); return; }
    setLoading(true);
    try {
      const o = await getOrg(orgId);
      setOrg(o);
      // Fetch all org devices + their catalog rows (to get the
      // telegramNotifyEnabled flag + alert thresholds + display name).
      // At <100 devices per org this is a small batch — fine as a page load.
      const orgDevs = await getOrgDevices(orgId);
      const full = await Promise.all(
        orgDevs.map(async (od) => {
          const cat = await getDevice(od.deviceCode);
          return {
            deviceCode:              od.deviceCode,
            deviceName:              cat?.deviceName || od.deviceName || od.deviceCode,
            tankCapacityLitres:      cat?.tankCapacityLitres || 0,
            alertLowPct:             cat?.alertLowPct ?? null,
            alertHighPct:            cat?.alertHighPct ?? null,
            telegramNotifyEnabled:   !!cat?.telegramNotifyEnabled,
          };
        })
      );
      setDevices(full);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [orgId]);

  if (!isOrgAdmin && !isSuperAdmin) {
    return (
      <div className="max-w-3xl mx-auto p-6">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">Notifications</h1>
        <p className="text-gray-600">This page is available to organisation administrators only.</p>
      </div>
    );
  }

  if (loading) {
    return <div className="max-w-5xl mx-auto p-6 text-gray-600">Loading…</div>;
  }

  if (!org) {
    return <Navigate to="/org" replace />;
  }

  // Super-admin gate: if the org doesn't have Telegram enabled at the
  // platform level, show an informative message instead of the panel.
  if (!org.telegramNotifyEnabled) {
    return (
      <div className="max-w-3xl mx-auto p-6">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">Telegram alerts</h1>
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-medium mb-1">Not enabled for your organisation yet</p>
          <p>
            Telegram alerts aren't active for {org.name || "your organisation"}. Please contact SenseFlow
            support to enable it — once enabled, you can subscribe up to 5 people and choose which tanks fire alerts.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto p-6">
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-gray-900">Telegram alerts</h1>
        <p className="text-sm text-gray-600 mt-1">
          Set up who gets Telegram alerts for {org.name || "your organisation"}'s tanks.
        </p>
      </div>
      <TelegramNotificationsPanel
        scope="org"
        scopeId={orgId}
        scopeLabel={org.name}
        devices={devices}
        botUsername={null /* platform default; super-admin override is read from the function side */}
        onDeviceToggleCommit={load}
      />
    </div>
  );
}
