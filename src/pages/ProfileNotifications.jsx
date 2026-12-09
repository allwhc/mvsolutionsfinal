// Individual user lands here when super-admin has granted them Telegram
// alerting capability on their user row. Mirrors OrgNotifications but
// scope is "user" and devices are their own personal subscriptions.

import { useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { getUserSubscriptions, getDevice } from "../firebase/db";
import TelegramNotificationsPanel from "../components/Notifications/TelegramNotificationsPanel";

export default function ProfileNotifications() {
  const { user, userData, isIndividual, isSuperAdmin } = useAuth();
  const uid = user?.uid || null;

  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);

  async function load() {
    if (!uid) { setLoading(false); return; }
    setLoading(true);
    try {
      // Pull the individual's personal device subscriptions, then the
      // catalog row for each to get telegramNotifyEnabled + thresholds.
      const subs = await getUserSubscriptions(uid);
      const full = await Promise.all(
        subs.map(async (s) => {
          const cat = await getDevice(s.deviceCode);
          return {
            deviceCode:             s.deviceCode,
            deviceName:             cat?.deviceName || s.deviceName || s.deviceCode,
            tankCapacityLitres:     cat?.tankCapacityLitres || 0,
            alertLowPct:            cat?.alertLowPct ?? null,
            alertHighPct:           cat?.alertHighPct ?? null,
            telegramNotifyEnabled:  !!cat?.telegramNotifyEnabled,
          };
        })
      );
      setDevices(full);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [uid]);

  // Access gate: individual users only (plus super-admin who can view
  // anyone's page — but super-admin would typically browse via the admin
  // notifications page, not this route).
  if (!isIndividual && !isSuperAdmin) {
    return (
      <div className="max-w-3xl mx-auto p-6">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">Notifications</h1>
        <p className="text-gray-600">
          This page is for personal accounts. Organisation members manage alerts via <a href="/org/notifications" className="text-blue-600 underline">Organisation → Notifications</a>.
        </p>
      </div>
    );
  }

  if (loading) {
    return <div className="max-w-5xl mx-auto p-6 text-gray-600">Loading…</div>;
  }

  // Super-admin gate: if the user doesn't have Telegram enabled at the
  // platform level, show an informative message instead of the panel.
  if (!userData?.telegramNotifyEnabled) {
    return (
      <div className="max-w-3xl mx-auto p-6">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">Telegram alerts</h1>
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-medium mb-1">Not enabled for your account yet</p>
          <p>
            Telegram alerts aren't active for your account. Please contact SenseFlow support to enable it —
            once enabled, you can subscribe up to 5 people (including family) and choose which tanks fire alerts.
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
          Set up who gets Telegram alerts for your tanks.
        </p>
      </div>
      <TelegramNotificationsPanel
        scope="user"
        scopeId={uid}
        scopeLabel={userData?.displayName || "your"}
        devices={devices}
        botUsername={null /* platform default */}
        onDeviceToggleCommit={load}
      />
    </div>
  );
}
