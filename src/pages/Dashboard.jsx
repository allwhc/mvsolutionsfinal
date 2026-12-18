import { useState, useEffect, useMemo, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useDebugMode } from "../context/DebugModeContext";
import { useDevices } from "../hooks/useDevices";
import { useDashboardAlertSound } from "../hooks/useDashboardAlertSound";
import { useDebouncedAlerts } from "../hooks/useDebouncedAlerts";
import { getOrgGroups, updateUserDoc, updateOrgGroup, unsubscribeFromDevice, removeDeviceFromOrg, getRemoveFromOrgImpact } from "../firebase/db";
import DeviceCard from "../components/DeviceCard/DeviceCard";
import DeviceAnalyticsModal from "../components/Analytics/DeviceAnalyticsModal";
import NotificationPermissionBanner from "../components/NotificationPermissionBanner";
import {
  DndContext, closestCenter, PointerSensor, useSensor, useSensors,
} from "@dnd-kit/core";
import {
  arrayMove, SortableContext, rectSortingStrategy, useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

// Unlocked-mode tile wrapper — requires DOUBLE-tap to open the device
// detail page. Single tap does nothing on its own so a stray touch while
// rearranging tiles doesn't accidentally leave the dashboard. Second tap
// must land within 400 ms of the first. touch-action: manipulation
// disables the browser's built-in double-tap-to-zoom on mobile so the
// second tap always reaches us. Locked mode uses its own path (no click
// handler at all) and is unaffected.
function DoubleTapNavigate({ to, children }) {
  const navigate = useNavigate();
  const lastTapRef = useRef(0);
  const handleClick = (e) => {
    const now = Date.now();
    if (now - lastTapRef.current < 400) {
      lastTapRef.current = 0;
      navigate(to);
    } else {
      lastTapRef.current = now;
    }
  };
  return (
    <div onClick={handleClick} style={{ touchAction: "manipulation", cursor: "pointer" }}>
      {children}
    </div>
  );
}

// One sortable cell — wraps each dashboard tile. Picks up dnd-kit's listeners
// only when the parent decides drag is allowed (locked=false, desktop, no
// search). When `enabled` is false this is a plain pass-through wrapper so
// the existing <Link> click behavior on locked-mode tiles isn't intercepted
// by drag listeners.
function SortableTile({ id, enabled, children }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !enabled,
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    cursor: enabled ? "grab" : undefined,
  };
  return (
    <div ref={setNodeRef} style={style} {...(enabled ? attributes : {})} {...(enabled ? listeners : {})}>
      {children}
    </div>
  );
}

// Sort the device list by the user's saved order. Codes not in the saved
// order get appended in their original (subscription) order so new devices
// always show up — at the end — rather than disappearing.
function applySavedOrder(devices, savedOrder) {
  if (!savedOrder || savedOrder.length === 0) return devices;
  const byCode = new Map(devices.map((d) => [d.deviceCode, d]));
  const out = [];
  for (const code of savedOrder) {
    const d = byCode.get(code);
    if (d) { out.push(d); byCode.delete(code); }
  }
  // Append anything new (subscription added since the order was saved).
  for (const d of byCode.values()) out.push(d);
  return out;
}

export default function Dashboard() {
  const { user, userData, isOrgAdmin, isOrgMember } = useAuth();
  const { devices, loading, refresh: refreshDevices } = useDevices();
  const navigate = useNavigate();

  // Kiosk entry — confirmation prompt then hand off to /kiosk (which
  // handles browser-native fullscreen on mount).
  const handleKioskLaunch = () => {
    if (window.confirm("Enter kiosk mode?\n\nThe browser will go fullscreen. Press Esc or the Exit button to leave.")) {
      navigate("/kiosk");
    }
  };
  // 1-min sustained-state debounce for level threshold alerts. Filters
  // out sensor oscillation (e.g. 55↔56 around a 55% threshold) that
  // used to fire the alert visual + sound on every jitter. Committed
  // state is exposed as a Map<deviceCode, isAlerting>; downstream
  // consumers behave "as if" the raw thresholds haven't been crossed
  // until the flip holds for DEBOUNCE_MS.
  const debouncedAlerts = useDebouncedAlerts(devices);

  // Build a version of devices where the alert thresholds are cleared
  // for tanks the debounce hasn't yet committed to alert. SensorCard's
  // flash + useDashboardAlertSound both read alertLowPct/alertHighPct
  // to decide whether to fire — nulling those fields is the cleanest
  // way to suppress the alert visual/audio without changing either
  // downstream. Once the debounce commits (raw crossing has held for
  // 1 min), the original thresholds pass through and the flash + beep
  // fire on the next render — same code paths as before.
  const debouncedDevices = useMemo(() => {
    return devices.map((d) => {
      if (debouncedAlerts.get(d.deviceCode)) return d;
      return { ...d, alertLowPct: null, alertHighPct: null };
    });
  }, [devices, debouncedAlerts]);

  // Edge-triggered audible alert when any device crosses a user-configured
  // alertLowPct / alertHighPct threshold. Silent for devices where the
  // user never set thresholds — only fires for alerts they activated.
  const { muted: soundMuted, toggleMuted: toggleSoundMuted } = useDashboardAlertSound(debouncedDevices);

  // Per-device analytics popup. Holds the deviceCode of whichever tile's
  // chart icon was clicked, or null when no modal is open. Firebase reads
  // happen lazily inside the modal — opening it is the trigger.
  const [analyticsDevice, setAnalyticsDevice] = useState(null);

  // Search box state — collapsed by default, expands on click. Matches
  // device name + code + location, case-insensitive. While search has
  // text it OVERRIDES the org/group filter and disables drag (per the
  // confirmed UX — search is a global "find my device" tool, not a
  // narrowing tool that interacts with reorder).
  const [searchOpen, setSearchOpen] = useState(false);
  // Hidden diagnostic toggle — flips SensorCard/TankViz from "resolved
  // level" (customer-friendly) to "raw firmware bits" (shows probe
  // faults). Off by default, session-only, not per-device. Discoverable
  // by admins/installers only via word-of-mouth.
  const { debugMode, setDebugMode } = useDebugMode();

  // Color-by-level toggle. OFF by default (classic blue water fill).
  // When ON, every level-showing card's water fill recolors to the
  // kiosk's 4-band palette so a user glancing at 10 tanks can spot the
  // Red/Amber/Blue/Green state in a sweep without reading percentages.
  // Stored per-browser so phone and laptop are independent. 'seen' key
  // tracks the one-time "New" dot on the header button — clears on
  // first interaction so the dot never reappears for the same browser.
  const [colorByLevel, setColorByLevel] = useState(
    () => localStorage.getItem("dash.colorByLevel") === "true"
  );
  useEffect(() => {
    localStorage.setItem("dash.colorByLevel", String(colorByLevel));
  }, [colorByLevel]);
  const [colorBadgeSeen, setColorBadgeSeen] = useState(
    () => localStorage.getItem("dash.colorByLevel.seen") === "true"
  );
  const markColorBadgeSeen = () => {
    if (colorBadgeSeen) return;
    setColorBadgeSeen(true);
    localStorage.setItem("dash.colorByLevel.seen", "true");
  };

  const [searchText, setSearchText] = useState("");
  const searchInputRef = useRef(null);
  useEffect(() => {
    if (searchOpen && searchInputRef.current) searchInputRef.current.focus();
  }, [searchOpen]);

  // Drag-to-reorder state. Saved per user at users/<uid>.dashboardOrder.
  // Hydrated from userData when AuthContext finishes loading.
  const [dashboardOrder, setDashboardOrder] = useState([]);
  useEffect(() => {
    setDashboardOrder(userData?.dashboardOrder || []);
  }, [userData?.dashboardOrder]);

  // Mobile detection (drag disabled on phones, per design). 768 = Tailwind md.
  // Listen for resize so a user rotating their tablet picks up the change.
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false
  );
  useEffect(() => {
    function onResize() { setIsNarrow(window.innerWidth < 768); }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // dnd-kit pointer sensor — small activation distance prevents accidental
  // drags when the user is just trying to tap (especially on the chart icon).
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [filter, setFilter] = useState("all"); // "all" | "org" | groupId
  const [groups, setGroups] = useState([]);
  // Add-to-wing modal state. Non-null while the modal is open. Only
  // renders when the current filter is a specific wing/group AND the
  // user is orgAdmin. Contains the group object being edited.
  const [addToWingModal, setAddToWingModal] = useState(null);
  const [selectedToAdd, setSelectedToAdd] = useState(new Set());
  const [locked, setLocked] = useState(() => {
    // Persist lock state across navigations — only user toggles it
    const saved = localStorage.getItem("dashboardLocked");
    return saved === null ? true : saved === "true";
  });

  const toggleLock = () => {
    setLocked((prev) => {
      const next = !prev;
      localStorage.setItem("dashboardLocked", String(next));
      return next;
    });
  };

  const isOrg = isOrgAdmin || isOrgMember;
  const orgId = userData?.orgId;

  // Load org groups for filtering
  useEffect(() => {
    if (isOrg && orgId) {
      getOrgGroups(orgId).then(setGroups);
    }
  }, [isOrg, orgId]);

  // Greeting based on time of day
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good Morning" : hour < 17 ? "Good Afternoon" : "Good Evening";

  // Memoised: devices NOT already in the wing the add-modal is
  // targeting. Empty when the modal is closed. Must live above any
  // early returns to keep hook count stable across renders
  // (React rule-of-hooks / error #310).
  const addableDevices = useMemo(() => {
    if (!addToWingModal) return [];
    const inWing = new Set(addToWingModal.deviceCodes || []);
    return devices.filter((d) => !inWing.has(d.deviceCode));
  }, [addToWingModal, devices]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600"></div>
      </div>
    );
  }

  if (devices.length === 0) {
    return (
      <div className="text-center py-20">
        <h2 className="text-2xl font-bold text-gray-900 mb-2">
          {greeting}, {userData?.displayName?.split(" ")[0] || "there"}
        </h2>
        {isOrg && (
          <p className="text-blue-600 font-medium mb-4">{userData?.orgName || orgId}</p>
        )}
        <p className="text-gray-500 mb-6">Add a device to start monitoring</p>
        <Link
          to="/subscribe"
          className="inline-block bg-blue-600 text-white px-6 py-2.5 rounded-lg text-sm font-medium hover:bg-blue-700"
        >
          Add Device
        </Link>
        <p className="text-gray-400 text-xs mt-8 max-w-sm mx-auto leading-relaxed">
          Discover SenseFlow's complete water management solutions — smart monitoring for tanks and control for automated valve & pump.{" "}
          <a href="https://senseflow.in" target="_blank" className="text-blue-500 hover:underline">Visit senseflow.in</a>
        </p>
      </div>
    );
  }

  // Active search overrides the org filter entirely — "find any of my devices"
  // is global to the user's subscription set, not narrowed by the current tab.
  const searchActive = searchOpen && searchText.trim().length > 0;

  // Filter devices: search first (global), else apply the wing filter.
  //   all       → every device the user can see (unassigned live here too)
  //   <groupId> → devices in that specific wing/group
  // Uses debouncedDevices so the alertLowPct/alertHighPct fields carried
  // into SensorCard already reflect the 1-min sustained-state debounce.
  // Tanks that only momentarily crossed a threshold pass through with
  // thresholds nulled — SensorCard's flash + audible alert both see
  // "no threshold" and stay quiet until the crossing holds.
  const filteredDevices = debouncedDevices.filter((d) => {
    if (searchActive) {
      const t = searchText.trim().toLowerCase();
      const blob = `${d.deviceCode} ${d.deviceName || ""} ${d.location || ""}`.toLowerCase();
      return blob.includes(t);
    }
    if (filter === "all") return true;
    const group = groups.find((g) => g.groupId === filter);
    if (group) return group.deviceCodes?.includes(d.deviceCode);
    return true;
  });

  // Apply the user's saved drag order. Anything not in the saved order
  // (newly subscribed) appears at the end automatically.
  const orderedDevices = applySavedOrder(filteredDevices, dashboardOrder);

  // Count online/offline — device-class aware. Pumps (deviceClass=4)
  // don't write /info/online + /info/lastSeen; they push /live on
  // state change with a 20-sec min-gap rate limit AND a periodic
  // heartbeat push every 4 min. 10-min freshness window catches a
  // missed heartbeat cycle without flagging idle-but-healthy pumps
  // as offline too eagerly. Sensors/valves/motors keep the classic
  // 15-min /info/lastSeen check they already implement.
  const isDeviceOnline = (d) => {
    if (d.info?.deviceClass === 4) {
      const ts = d.live?.ts;
      return ts ? (Date.now() - ts) < 600000 : false;   // 10 min
    }
    const lastSeen = d.info?.lastSeen;
    const isStale = lastSeen ? (Date.now() - lastSeen) > 900000 : true;
    return d.info?.online && !isStale;
  };
  const onlineCount = orderedDevices.filter(isDeviceOnline).length;

  // Drag is allowed only when:
  //   1. Dashboard is UNLOCKED (lock icon signals "edit mode")
  //   2. Screen is wide enough (mobile has no drag)
  //   3. Search has no text (search disables drag — confusing otherwise)
  const dragEnabled = !locked && !isNarrow && !searchActive;

  async function handleDragEnd(event) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = orderedDevices.findIndex((d) => d.deviceCode === active.id);
    const newIndex = orderedDevices.findIndex((d) => d.deviceCode === over.id);
    if (oldIndex < 0 || newIndex < 0) return;

    // Reorder the visible list, then build the new global order. We rebuild
    // from the ALL-devices set so devices outside the current filter (if any)
    // keep their relative position.
    const newVisibleOrder = arrayMove(orderedDevices, oldIndex, newIndex).map((d) => d.deviceCode);
    const visibleSet = new Set(newVisibleOrder);
    const fullOrder = [];
    let visibleIdx = 0;
    // Walk current saved order + any uncovered devices, replacing visible
    // slots with the freshly reordered sequence.
    const fallback = [...newVisibleOrder, ...devices.filter((d) => !visibleSet.has(d.deviceCode)).map((d) => d.deviceCode)];
    const current = dashboardOrder.length ? dashboardOrder : devices.map((d) => d.deviceCode);
    for (const code of current) {
      if (visibleSet.has(code)) {
        fullOrder.push(newVisibleOrder[visibleIdx++]);
      } else {
        fullOrder.push(code);
      }
    }
    // Append any device the saved order didn't know about.
    for (const code of fallback) {
      if (!fullOrder.includes(code)) fullOrder.push(code);
    }

    setDashboardOrder(fullOrder);   // optimistic
    if (user?.uid) {
      try { await updateUserDoc(user.uid, { dashboardOrder: fullOrder }); }
      catch (e) { console.error("Failed to save dashboard order:", e); }
    }
  }

  // Wing/group membership editing. Only orgAdmin can call these; the UI
  // that triggers them is hidden for members. Optimistic — local groups
  // state updates immediately so the tile appears/disappears from the
  // wing tab without waiting for Firestore.
  async function removeDeviceFromWing(groupId, deviceCode) {
    if (!orgId) return;
    if (!confirm("Remove this device from the wing?")) return;
    const g = groups.find((x) => x.groupId === groupId);
    if (!g) return;
    const nextCodes = (g.deviceCodes || []).filter((c) => c !== deviceCode);
    setGroups((prev) => prev.map((x) => x.groupId === groupId ? { ...x, deviceCodes: nextCodes } : x));
    try { await updateOrgGroup(orgId, groupId, { deviceCodes: nextCodes }); }
    catch (e) { console.error("Failed to remove from wing:", e); alert("Failed to remove — try again"); }
  }

  // Personal dashboard removal — different from wing removal (which just
  // drops the tile from a group but keeps the device on other wings/the
  // "All" tab). This one severs the user's subscription entirely so the
  // tile disappears from their dashboard everywhere.
  //   • Individual account → deletes subscriptions/{uid}/devices/{code}
  //     plus its subscriber index. Only affects THIS user; other people
  //     who also subscribe to the same device keep it. Reversible via
  //     the "+ Add Device" flow.
  //   • Org account (orgAdmin only) → removes the device from the org's
  //     shared list (orgDevices/{orgId}/devices/{code}). Affects every
  //     org member's dashboard since the org account has one shared
  //     device list, not per-user subs.
  // Catalog, RTDB (/live, /info, /history, /commands), and other users'
  // subs are untouched — reversible without data loss.
  async function removeDeviceFromDashboard(deviceCode, deviceName) {
    const label = deviceName || deviceCode;
    if (isOrg) {
      if (!orgId) return;
      // Fetch impact BEFORE showing the confirm so admin sees the real
      // effect of what they're about to do (count of personal subs who
      // lose access, whether the owner stays, whether "open" mode
      // exempts anyone). Spec locked 2026-12-09.
      let impact;
      try {
        impact = await getRemoveFromOrgImpact(orgId, deviceCode);
      } catch (e) {
        console.warn("getRemoveFromOrgImpact failed, using generic confirm:", e);
        impact = null;
      }
      const orgName = userData?.orgName || "the organisation";
      let msg;
      if (!impact) {
        msg = `Remove ${label} from ${orgName}?\n\nThis affects every org member. Device data and history are preserved.`;
      } else if (!impact.willWipe) {
        // Open-mode device — detach-from-org is non-destructive.
        msg =
          `Remove ${label} from ${orgName}?\n\n` +
          `This device is marked OPEN — all personal subscribers keep access.\n` +
          `It will just disappear from your org's dashboard.\n\n` +
          `Super-admin can restore the org attachment later.`;
      } else {
        // Private (invite/pin) — non-owner personal subs will be wiped.
        const ownerLine = impact.ownerInfo
          ? `  • ${impact.ownerInfo.name || impact.ownerInfo.email || "the current owner"} stays as device owner\n`
          : `  • Device has no owner — becomes available for a new owner to claim\n`;
        const subLine = impact.nonOwnerSubCount > 0
          ? `  • ${impact.nonOwnerSubCount} personal subscriber${impact.nonOwnerSubCount === 1 ? "" : "s"} will lose access\n`
          : `  • No personal subscribers to remove\n`;
        msg =
          `Remove ${label} from ${orgName}?\n\n` +
          `This will:\n` +
          `  • Remove it from every org member's dashboard\n` +
          subLine +
          ownerLine +
          `\nCannot be undone from your side — only super-admin can restore.`;
      }
      if (!confirm(msg)) return;
      try {
        await removeDeviceFromOrg(orgId, deviceCode);
        // Firestore delete doesn't trigger useDevices's listeners
        // (those cover RTDB, not orgDevices). Explicit refresh so the
        // tile disappears immediately instead of on next page load.
        refreshDevices();
      } catch (e) {
        console.error("Failed to remove from org dashboard:", e);
        alert("Failed to remove — try again");
      }
    } else {
      if (!user) return;
      if (!confirm(`Remove ${label} from your dashboard?\n\nDevice history and settings are preserved. You can re-add the device anytime.`)) return;
      try {
        await unsubscribeFromDevice(user.uid, deviceCode);
        refreshDevices();
      } catch (e) {
        console.error("Failed to unsubscribe:", e);
        alert("Failed to remove — try again");
      }
    }
  }

  async function commitAddToWing() {
    if (!orgId || !addToWingModal) return;
    const g = addToWingModal;
    const current = new Set(g.deviceCodes || []);
    for (const c of selectedToAdd) current.add(c);
    const nextCodes = Array.from(current);
    setGroups((prev) => prev.map((x) => x.groupId === g.groupId ? { ...x, deviceCodes: nextCodes } : x));
    try { await updateOrgGroup(orgId, g.groupId, { deviceCodes: nextCodes }); }
    catch (e) { console.error("Failed to add to wing:", e); alert("Failed to add — try again"); }
    setAddToWingModal(null);
    setSelectedToAdd(new Set());
  }

  return (
    <div>
      <NotificationPermissionBanner />

      {/* Welcome header */}
      <div className="mb-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">
              {greeting}, {userData?.displayName?.split(" ")[0] || "there"}
            </h1>
            {isOrg && (
              <p className="text-blue-600 font-medium text-sm mt-0.5">
                {userData?.orgName || orgId}
              </p>
            )}
            <p className="text-sm text-gray-500 mt-1">
              {/* Dashboard header shows just total — "1 online, 1
                  offline" wording caused customer panic even when
                  the offline was a brief router hiccup. Fleet
                  connectivity oversight lives on the Organisation
                  page, where an admin managing multiple devices
                  legitimately wants to see connected count. */}
              {filteredDevices.length} device{filteredDevices.length !== 1 ? "s" : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {/* Search — expands inline when icon clicked. Matches device
                name, code, location. Active search overrides org filter
                and disables drag-to-reorder. */}
            {searchOpen ? (
              <div className="flex items-center bg-white border border-blue-300 rounded-lg overflow-hidden">
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Search any device…"
                  className="px-3 py-1.5 text-sm focus:outline-none w-44 sm:w-56"
                />
                <button
                  onClick={() => { setSearchText(""); setSearchOpen(false); }}
                  className="px-2 text-gray-400 hover:text-gray-600"
                  aria-label="Close search"
                  title="Close search"
                >
                  ✕
                </button>
              </div>
            ) : (
              <button
                onClick={() => setSearchOpen(true)}
                className="p-2 rounded-lg bg-gray-100 text-gray-500 hover:bg-gray-200"
                title="Search devices"
                aria-label="Search devices"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </button>
            )}
            {/* Kiosk / fullscreen wall-display mode. Confirms first,
                then navigates to /kiosk (which triggers native
                fullscreen on mount). */}
            <button
              onClick={handleKioskLaunch}
              className="p-2 rounded-lg bg-gray-100 text-gray-500 hover:bg-gray-200"
              title="Kiosk view (fullscreen)"
              aria-label="Enter kiosk view"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V6a2 2 0 012-2h2M4 16v2a2 2 0 002 2h2m8-16h2a2 2 0 012 2v2m-4 12h2a2 2 0 002-2v-2" />
              </svg>
            </button>

            {/* Color-by-level toggle — recolors every level-showing card's
                water fill into the kiosk Red/Amber/Blue/Green bands so a
                sweep across many tanks surfaces the overall health at a
                glance. localStorage per-browser; small "New" ping on
                first visit dismisses on first click. */}
            <button
              onClick={() => { setColorByLevel((v) => !v); markColorBadgeSeen(); }}
              className={`relative p-2 rounded-lg transition-colors ${
                colorByLevel ? "bg-emerald-100 text-emerald-700" : "bg-gray-100 text-gray-500 hover:bg-gray-200"
              }`}
              title={colorByLevel
                ? "Color by level ON — tanks colored Red (low) / Amber (half) / Blue (good) / Green (full). Click to turn off."
                : "Color tanks by level — Red<25%, Amber<50%, Blue<75%, Green≥75%. Click to turn on."}
              aria-label="Toggle color-by-level"
            >
              {/* Rainbow stripes icon. Four horizontal bars matching
                  the Red/Amber/Blue/Green band order. Pure SVG, no
                  external deps. */}
              <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                <rect x="4" y="5"  width="16" height="3" rx="1" fill="#16a34a" stroke="none" />
                <rect x="4" y="9"  width="16" height="3" rx="1" fill="#0284c7" stroke="none" />
                <rect x="4" y="13" width="16" height="3" rx="1" fill="#f59e0b" stroke="none" />
                <rect x="4" y="17" width="16" height="3" rx="1" fill="#dc2626" stroke="none" />
              </svg>
              {!colorBadgeSeen && (
                <span className="absolute -top-0.5 -right-0.5 flex h-3 w-3">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-500 border border-white"></span>
                </span>
              )}
            </button>

            {/* Hidden probe-diagnostic toggle. Session-only (no localStorage)
                so accidentally-turned-on state clears on refresh. Deliberately
                unobtrusive: no icon change, no colour indication when off.
                Intended for admins / installers who know it exists. */}
            <button
              onClick={() => {
                if (debugMode) {
                  // Turning OFF is instant — no confirm needed.
                  setDebugMode(false);
                  return;
                }
                // Turning ON exposes raw sensor faults that customers
                // are not meant to see. Gate with a confirm so a stray
                // click doesn't accidentally flip a customer's dashboard
                // into diagnostic view.
                if (window.confirm("Turn ON probe diagnostic view? This will show raw sensor error states across all your tanks.")) {
                  setDebugMode(true);
                }
              }}
              className={`p-2 rounded-lg transition-colors ${
                debugMode ? "bg-purple-100 text-purple-700" : "bg-gray-100 text-gray-500 hover:bg-gray-200"
              }`}
              title={debugMode ? "Probe diagnostic ON — showing raw sensor state" : "Probe diagnostic"}
              aria-label="Toggle probe diagnostic view"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.05-.75.082m.75-.082a24.301 24.301 0 014.5 0m0 0v5.714c0 .597.237 1.17.659 1.591L19.8 15.3M14.25 3.104c.251.023.501.05.75.082M19.8 15.3l-1.57.393A9.065 9.065 0 0112 15a9.065 9.065 0 00-6.23-.693L5 14.5m14.8.8l1.402 1.402c1.232 1.232.65 3.318-1.067 3.611A48.309 48.309 0 0112 21c-2.773 0-5.491-.235-8.135-.687-1.718-.293-2.3-2.379-1.067-3.61L5 14.5" />
              </svg>
            </button>
            {/* Alert sound toggle. Only beeps for user-configured thresholds. */}
            <button
              onClick={toggleSoundMuted}
              className={`p-2 rounded-lg transition-colors ${
                soundMuted ? "bg-gray-100 text-gray-500" : "bg-blue-100 text-blue-700"
              }`}
              title={soundMuted ? "Alert sounds muted — tap to enable" : "Alert sounds on — tap to mute"}
              aria-label={soundMuted ? "Enable alert sounds" : "Mute alert sounds"}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {soundMuted ? (
                  // Bell with slash — muted
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M13.73 21a2 2 0 01-3.46 0M18.63 13A17.888 17.888 0 0118 8M6.26 6.26A5.986 5.986 0 006 8c0 7-3 9-3 9h14M18 8a6 6 0 00-9.33-5M3 3l18 18" />
                ) : (
                  // Bell
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                )}
              </svg>
            </button>
            <button
              onClick={toggleLock}
              className={`p-2 rounded-lg transition-colors ${locked ? "bg-gray-100 text-gray-500" : "bg-yellow-100 text-yellow-700"}`}
              title={locked ? "Dashboard locked — tap to unlock" : "Dashboard unlocked — tap to lock"}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {locked ? (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                ) : (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 11V7a4 4 0 118 0m-4 8v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z" />
                )}
              </svg>
            </button>
            <Link
              to="/subscribe"
              className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700"
            >
              + Add Device
            </Link>
          </div>
        </div>
      </div>

      {/* Lock status bar */}
      {!locked && (
        <div className="bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-1.5 mb-4 flex items-center gap-2">
          <svg className="w-4 h-4 text-yellow-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 11V7a4 4 0 118 0m-4 8v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z" />
          </svg>
          <span className="text-xs text-yellow-700 font-medium">Dashboard unlocked — tap devices to view details</span>
        </div>
      )}

      {/* Filter tabs */}
      {isOrg && (
        <div className="flex flex-wrap gap-2 mb-4">
          <button
            onClick={() => setFilter("all")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              filter === "all" ? "bg-blue-100 text-blue-700" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
            }`}
          >
            All ({devices.length})
          </button>
          {groups.map((g) => (
            <button
              key={g.groupId}
              onClick={() => setFilter(g.groupId)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                filter === g.groupId ? "bg-indigo-100 text-indigo-700" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
              }`}
            >
              {g.name}
            </button>
          ))}
        </div>
      )}

      {/* Wing management bar — appears only when viewing a specific
          wing/group tab AND the current user is orgAdmin. Members see
          nothing extra. */}
      {(() => {
        const activeGroup = groups.find((g) => g.groupId === filter);
        if (!activeGroup || !isOrgAdmin) return null;
        return (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2">
            <div className="text-xs text-indigo-800">
              <span className="font-semibold">{activeGroup.name}</span>
              <span className="ml-2 text-indigo-600">{(activeGroup.deviceCodes || []).length} device{(activeGroup.deviceCodes || []).length !== 1 ? "s" : ""}</span>
            </div>
            <button
              onClick={() => { setAddToWingModal(activeGroup); setSelectedToAdd(new Set()); }}
              className="text-xs font-semibold bg-indigo-600 text-white px-3 py-1.5 rounded-lg hover:bg-indigo-700"
            >
              + Add device to {activeGroup.name}
            </button>
          </div>
        );
      })()}

      {/* Device grid. When drag is enabled the grid is wrapped with
          dnd-kit. When disabled we render the same grid with no drag
          listeners attached so taps, locks, and Link clicks behave
          exactly as before. */}
      {orderedDevices.length === 0 ? (
        <p className="text-gray-400 text-sm text-center py-10">
          {searchActive ? "No devices match that search" : "No devices in this filter"}
        </p>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={orderedDevices.map((d) => d.deviceCode)} strategy={rectSortingStrategy}>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {orderedDevices.map((d) => {
                const card = (
                  <DeviceCard
                    deviceCode={d.deviceCode}
                    deviceName={d.deviceName}
                    live={d.live}
                    info={d.info}
                    catalog={d.catalog}
                    isOnline={isDeviceOnline(d)}
                    lastCleanedAt={d.lastCleanedAt}
                    cleanIntervalDays={d.cleanIntervalDays}
                    tankCapacityLitres={d.tankCapacityLitres}
                    alertLowPct={d.alertLowPct}
                    alertHighPct={d.alertHighPct}
                    valveAlertOpenHours={d.valveAlertOpenHours}
                    valveAlertClosedHours={d.valveAlertClosedHours}
                    onOpenAnalytics={() => setAnalyticsDevice(d)}
                    colorByLevel={colorByLevel}
                  />
                );
                const inner = locked ? (
                  <div className="cursor-default">{card}</div>
                ) : (
                  // Unlocked mode: require DOUBLE-tap to open detail. A
                  // single tap while rearranging tiles used to sometimes
                  // navigate away mid-slide; requiring two quick taps
                  // filters those out. Drag still activates on 6 px
                  // movement so intentional rearranging is unchanged.
                  <DoubleTapNavigate to={`/device/${d.deviceCode}`}>{card}</DoubleTapNavigate>
                );
                // Wing X button — only rendered when viewing a specific
                // wing tab AND the user is orgAdmin AND the dashboard is
                // unlocked (matches the lock semantics used for drag).
                // Positioned over the tile's top-right corner;
                // stopPropagation on click so it doesn't also trigger
                // the tile's <Link> navigation.
                const activeGroup = groups.find((g) => g.groupId === filter);
                const showRemoveX = activeGroup && isOrgAdmin && !locked;

                // Personal dashboard-remove button — separate from wing
                // remove. Visible when the dashboard is unlocked AND the
                // viewer has the authority to remove this tile:
                //   • Individual account → any user can remove their own
                //     dashboard subscription. If they happen to be the
                //     owner, unsubscribeFromDevice() cascades ownership
                //     to the next-oldest subscriber automatically.
                //   • Org account → only orgAdmin (matches wing-remove
                //     permissioning; ordinary members can't restructure
                //     the shared org device list)
                // Rendered slightly left of the wing-remove button when
                // both apply so they don't stack visually.
                const canRemoveFromDashboard = !locked && (
                  isOrg ? isOrgAdmin : !!user
                );
                return (
                  <SortableTile key={d.deviceCode} id={d.deviceCode} enabled={dragEnabled}>
                    <div className="relative group">
                      {inner}
                      {/* Wing-detach button — small minus icon, quiet
                          at rest (grey, low opacity) so the tile stays
                          calm. Reveals red confirm styling on hover so
                          the affordance is unmistakable when the admin
                          actually reaches for it. Minus (−) icon reads
                          as "remove from list," not "delete forever"
                          (× was too alarming). */}
                      {showRemoveX && (
                        <button
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); removeDeviceFromWing(activeGroup.groupId, d.deviceCode); }}
                          onMouseDown={(e) => e.stopPropagation()}
                          className="absolute top-1.5 right-1.5 z-10 w-[22px] h-[22px] rounded-full flex items-center justify-center shadow-sm transition-all
                                     bg-white/80 text-gray-400 ring-1 ring-gray-300 opacity-40
                                     group-hover:opacity-100
                                     hover:bg-red-500 hover:text-white hover:ring-red-500"
                          title={`Remove from ${activeGroup.name}`}
                          aria-label={`Remove device from ${activeGroup.name}`}
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={3}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M20 12H4" />
                          </svg>
                        </button>
                      )}
                      {/* Dashboard-remove button — mirrors the wing-
                          remove style so users learn ONE gesture ("hover
                          reveals minus, click to remove"). Sits 8 px to
                          the left of the wing button when both are shown
                          so they don't overlap. Preserves the same
                          hover-red confirm affordance. */}
                      {canRemoveFromDashboard && (
                        <button
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); removeDeviceFromDashboard(d.deviceCode, d.deviceName); }}
                          onMouseDown={(e) => e.stopPropagation()}
                          style={{ right: showRemoveX ? "34px" : "6px" }}
                          className="absolute top-1.5 z-10 w-[22px] h-[22px] rounded-full flex items-center justify-center shadow-sm transition-all
                                     bg-white/80 text-gray-400 ring-1 ring-gray-300 opacity-40
                                     group-hover:opacity-100
                                     hover:bg-red-500 hover:text-white hover:ring-red-500"
                          title="Remove from dashboard"
                          aria-label="Remove device from dashboard"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={3}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M20 12H4" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </SortableTile>
                );
              })}
            </div>
          </SortableContext>
        </DndContext>
      )}

      {/* Drag-mode hint — only when drag is genuinely active. */}
      {dragEnabled && orderedDevices.length > 1 && (
        <p className="text-center text-xs text-gray-400 mt-3">
          Drag tiles to reorder. Your layout is saved automatically.
        </p>
      )}

      {/* Quick-analytics modal — lazily renders, only Firebase-loads when open. */}
      {analyticsDevice && (
        <DeviceAnalyticsModal
          deviceCode={analyticsDevice.deviceCode}
          deviceName={analyticsDevice.deviceName}
          tankCapacityLitres={analyticsDevice.tankCapacityLitres}
          currentPct={analyticsDevice.live?.confirmedPct}
          currentBits={analyticsDevice.live?.sensorBits}
          sensorType={analyticsDevice.info?.sensorType ?? analyticsDevice.sensorType ?? 1}
          sensorCount={analyticsDevice.info?.sensorCount ?? analyticsDevice.sensorCount ?? 4}
          onClose={() => setAnalyticsDevice(null)}
        />
      )}

      {/* Add-to-wing modal — orgAdmin picks devices to attach to the
          currently viewed wing. Shows only devices NOT already in this
          wing. Multi-select via checkboxes, one commit on Save. */}
      {addToWingModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
             onClick={() => { setAddToWingModal(null); setSelectedToAdd(new Set()); }}>
          <div className="bg-white rounded-xl p-5 w-full max-w-md max-h-[80vh] flex flex-col"
               onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">Add devices to {addToWingModal.name}</h3>
            <p className="text-xs text-gray-500 mb-3">Pick one or more devices to attach to this wing.</p>
            {addableDevices.length === 0 ? (
              <p className="text-gray-400 text-sm py-8 text-center">Every device is already in this wing.</p>
            ) : (
              <div className="flex-1 overflow-y-auto border border-gray-200 rounded-lg divide-y">
                {addableDevices.map((d) => {
                  const checked = selectedToAdd.has(d.deviceCode);
                  return (
                    <label key={d.deviceCode}
                           className="flex items-center gap-3 px-3 py-2 hover:bg-gray-50 cursor-pointer">
                      <input type="checkbox" checked={checked} onChange={(e) => {
                        const next = new Set(selectedToAdd);
                        if (e.target.checked) next.add(d.deviceCode); else next.delete(d.deviceCode);
                        setSelectedToAdd(next);
                      }} />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-gray-900 truncate">
                          {d.info?.userAssignedName || d.deviceName || d.deviceCode}
                        </div>
                        <div className="text-[11px] text-gray-500 font-mono truncate">{d.deviceCode}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="flex gap-2 mt-3">
              <button onClick={commitAddToWing}
                      disabled={selectedToAdd.size === 0}
                      className="flex-1 bg-indigo-600 text-white py-2 rounded-lg text-sm font-medium disabled:opacity-50 hover:bg-indigo-700">
                Add {selectedToAdd.size > 0 ? `(${selectedToAdd.size})` : ""}
              </button>
              <button onClick={() => { setAddToWingModal(null); setSelectedToAdd(new Set()); }}
                      className="px-4 py-2 bg-gray-100 text-gray-600 rounded-lg text-sm">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
