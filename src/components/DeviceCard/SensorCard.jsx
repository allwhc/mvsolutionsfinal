import { useState, useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import TankViz, { formatTimestamp } from "./TankViz";
import CleaningBadge from "./CleaningBadge";
import { sendRefreshCommand, listenToValveConfig } from "../../firebase/rtdb";
import { useDebugMode } from "../../context/DebugModeContext";
import { resolveLevel } from "../../utils/resolveLevel";

// Determine card flash class — cleaning never causes flash, only badge.
// Thresholds come from React state on DeviceDetail and are initialised to
// the empty string when the user hasn't set them. `"" != null` is true,
// and `pct >= ""` coerces to `pct >= 0` (always true) which would
// permanently flash the card green. Treat "", null, and undefined the
// same — no threshold configured. Also Number()-coerce the threshold so
// a string like "80" compares numerically against confirmedPct.
function hasThreshold(v) {
  return v !== null && v !== undefined && v !== "" && !Number.isNaN(Number(v));
}

function getAlertFlash({ sensorError, sensorOffline, confirmedPct, alertLowPct, alertHighPct }) {
  // Priority 1a: Hard sensor error (probe fault / DIP bits inconsistent) — purple pulse.
  //   Reading is untrustworthy, needs fault investigation.
  if (sensorError) return "animate-pulse-purple";
  // Priority 1b: Ultrasonic sensor-missing / dead (bit 0x20 set after
  //   15 consecutive failed bursts) — amber pulse, NOT purple.
  //   Reading shown on the card is the last-known-good value held from
  //   zone memory while the hardware is unreachable. Soft warning so
  //   the operator notices the "Check Sensor" badge inside the tank
  //   visualisation but isn't panicked into thinking the device died.
  if (sensorOffline) return "animate-pulse-yellow";
  // Priority 2: Level <= low threshold — red
  if (hasThreshold(alertLowPct)  && confirmedPct <= Number(alertLowPct))  return "animate-pulse-red";
  // Priority 3: Level >= high threshold — green
  if (hasThreshold(alertHighPct) && confirmedPct >= Number(alertHighPct)) return "animate-pulse-green";
  return "";
}

// Compute water column height in cm for an ultrasonic device.
//
// Prefer live.rawCm (accurate — actual sensor reading in cm from
// sensor face to water surface). Fall back to reverse-math from
// confirmedPct + geometry when rawCm is missing (older firmware). The
// reverse-math variant carries a small quantization error (~2 in)
// because pct is integer 0-100.
//
// Returns null if no meaningful depth can be computed (missing
// geometry, missing readings, or an offline / sensor-error state
// that would produce a misleading number).
function computeWaterDepthCm({ rawCm, pct, tankHeightCm, overflowCm, suctionCm }) {
  const tank = Number(tankHeightCm);
  if (!isFinite(tank) || tank <= 0) return null;
  // Consistency guard: when Level reports 0% force Depth to 0 so the
  // card never shows the confusing combo "Level 0% / Depth 63 cm" that
  // arises when firmware's Layer-4 pct is held at 0 while rawCm keeps
  // updating. Only matches an EXPLICIT number 0 — leaves null/undefined
  // alone so the sticky-value cache in SensorCard still works unaffected
  // during /live subscription gaps. 100% is NOT capped (users read
  // "100% + 63 cm water column" naturally); only the 0% case is a bug.
  if (pct === 0) return 0;
  const ovfl    = Number(overflowCm) || 0;
  const suction = Number(suctionCm)  || 0;
  // Effective range: from suction pipe (bottom cutoff) to overflow
  // pipe (top cutoff). If either is disabled it collapses to
  // sensor face → tank bottom / tank top.
  const suctionCutoffCm = suction > 0 && suction < tank ? tank - suction : tank;
  const topCutoffCm     = ovfl    > 0 && ovfl    < tank ? ovfl           : 0;

  // Preferred path: firmware sent live.rawCm (distance sensor→water).
  const rc = Number(rawCm);
  if (isFinite(rc) && rc > 0) {
    let depth = suctionCutoffCm - rc;
    if (depth < 0) depth = 0;
    if (depth > suctionCutoffCm - topCutoffCm) depth = suctionCutoffCm - topCutoffCm;
    return depth;
  }

  // Fallback: reverse-compute from pct. Loses ~1 cm per pct step.
  const p = Number(pct);
  if (isFinite(p) && p >= 0 && p <= 100) {
    const usable = suctionCutoffCm - topCutoffCm;
    if (usable <= 0) return null;
    return (p / 100) * usable;
  }
  return null;
}

// sensorType: 0=none, 1=DIP, 2=ultrasonic
// onOpenAnalytics: optional callback. When provided, the chart icon opens
// the analytics popup via that callback instead of navigating to Device
// Detail. Dashboard supplies it; Device Detail leaves it out so its inline
// chart icon (if any) keeps original behavior.
export default function SensorCard({ deviceCode, deviceName, live, info, catalog, isOnline, lastCleanedAt, cleanIntervalDays, tankCapacityLitres, alertLowPct, alertHighPct, onOpenAnalytics, colorByLevel }) {
  const { debugMode } = useDebugMode();
  const sensorType = info?.sensorType ?? catalog?.sensorType ?? 1;
  const sensorCount = info?.sensorCount ?? catalog?.sensorCount ?? 4;
  // Sticky "last-good value" cache. When /live.confirmedPct is a real
  // number from firmware we remember it; when it goes missing (RTDB
  // subscription momentary gap, device restarting + warmup gate hasn't
  // released first push yet) we fall back to the remembered value
  // instead of flashing a bogus 0% on the card.
  //
  // Only pct, bits, and rawCm are stickied — the three fields the UI
  // actually renders. Flags are read through as-is so a transient
  // sensorError or sensorOffline bit is honored immediately (we don't
  // want to mask a real error with a stale reading).
  //
  // First-ever page load with no cached value → refs stay null → the
  // existing `?? 0` fallbacks kick in → card shows 0% once as before.
  // After the first real value arrives → refs populate → any later
  // missing-field moment keeps showing the last known number.
  const lastGoodPctRef  = useRef(null);
  const lastGoodBitsRef = useRef(null);
  const lastGoodRawCmRef = useRef(null);

  const livePct   = live?.confirmedPct;
  const liveBits  = live?.sensorBits;
  const liveRawCm = live?.rawCm;

  // Update cache when firmware gives us a real number.
  if (typeof livePct   === "number") lastGoodPctRef.current  = livePct;
  if (typeof liveBits  === "number") lastGoodBitsRef.current = liveBits;
  if (typeof liveRawCm === "number") lastGoodRawCmRef.current = liveRawCm;

  // Resolve what we'll actually use for rendering: fresh value if present,
  // else sticky last-good, else the old `?? 0` default.
  const rawBits = typeof liveBits === "number" ? liveBits
                : lastGoodBitsRef.current !== null ? lastGoodBitsRef.current
                : 0;
  const rawPct  = typeof livePct === "number" ? livePct
                : lastGoodPctRef.current !== null ? lastGoodPctRef.current
                : 0;
  const flags = live?.flags ?? 0;
  const rawSensorError = !!(flags & 0x01);
  // Raw firmware signal — true after 15 consecutive failed bursts
  // (~30 sec). This is the authoritative sensor-health state and we
  // keep it as `rawSensorOffline` for reasoning; see `sensorOffline`
  // below for what the UI actually reacts to.
  const rawSensorOffline = !!(flags & 0x20);
  // Visibility gate — the "Check Sensor" badge + amber pulse should
  // appear ONLY when probe-diagnostics mode is on at the dashboard.
  // Keeps regular customers from panicking over a transient 30-sec
  // sensor hiccup, while still letting any admin who flips the
  // header debug toggle spot which devices need investigation.
  // Hard sensor-error (bit 0x01) is NOT gated this way — that path
  // always surfaces because it indicates an active probe fault, not
  // a transient missing-pings condition.
  const sensorOffline = rawSensorOffline && debugMode;

  // For DIP sensors: normally use the "highest wet probe" resolved level
  // so a faulty lower probe doesn't wreck the customer's view. In debug
  // mode, expose the raw firmware bits so an installer can spot the
  // faulty probe. Ultrasonic sensors have no probe concept — pass raw
  // through untouched.
  let sensorBits, confirmedPct, sensorError;
  if (sensorType === 1 && !debugMode) {
    const { pct, filledBits } = resolveLevel(rawBits, sensorCount);
    sensorBits = filledBits;
    confirmedPct = pct;
    sensorError = false;
  } else {
    sensorBits = rawBits;
    confirmedPct = rawPct;
    sensorError = rawSensorError;
  }

  const flashClass = isOnline ? getAlertFlash({
    sensorError, sensorOffline, confirmedPct,
    alertLowPct, alertHighPct, lastCleanedAt, cleanIntervalDays,
  }) : "";

  const [analyticsOn, setAnalyticsOn] = useState(false);
  useEffect(() => {
    const unsub = listenToValveConfig(deviceCode, (cfg) => setAnalyticsOn(!!cfg?.analyticsOn));
    return () => unsub();
  }, [deviceCode]);

  return (
    <div className={`bg-white rounded-xl shadow-sm border p-4 transition-all ${
      isOnline ? "border-gray-200" : "border-gray-200 opacity-60"
    } ${flashClass}`}>
      {/* Header */}
      <div className="flex items-center justify-between mb-1">
        <div>
          <h3 className="font-semibold text-gray-900 text-sm">{deviceName || deviceCode}</h3>
          <p className="text-xs text-gray-400">{deviceCode}</p>
        </div>
        <div className="flex items-center gap-1.5">
          {analyticsOn && (
            onOpenAnalytics ? (
              <button
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); onOpenAnalytics(); }}
                title="Quick analytics snapshot"
                className="text-blue-600 hover:text-blue-800"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 12l3-3 3 3 5-5M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </button>
            ) : (
              <Link
                to={`/device/${deviceCode}#analytics`}
                onClick={(e) => e.stopPropagation()}
                title="View analytics"
                className="text-blue-600 hover:text-blue-800"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 12l3-3 3 3 5-5M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </Link>
            )
          )}
          <CleaningBadge lastCleanedAt={lastCleanedAt} cleanIntervalDays={cleanIntervalDays} />
          <span className={`w-2 h-2 rounded-full ${isOnline ? "bg-green-500" : "bg-gray-300"}`} />
          <span className="text-xs text-gray-500">{isOnline ? "Online" : "Offline"}</span>
        </div>
      </div>

      {/* Tank visualization. Depth is computed here (has the live +
          info + sensorType context) and passed to TankViz so the
          third stat pill renders alongside LEVEL + VOLUME. Only
          ultrasonic devices with enough data get a depth value;
          everything else passes null → pill hidden.

          v2026-11: when sensorOffline is true (bit 0x20 — firmware has
          seen 15+ consecutive failed bursts, ~30 sec of no valid pings)
          we keep showing the last-known pct and volume so the customer
          doesn't lose their reading, and overlay a "⚠ Check Sensor"
          badge inside the tank. Device is still online talking to cloud,
          only the sensor hardware has gone silent — this framing tells
          the customer "go look at the sensor physically" without making
          the whole tile useless. */}
      <div className="relative">
        <TankViz
          confirmedPct={confirmedPct}
          sensorBits={sensorBits}
          sensorCount={sensorCount}
          sensorError={sensorError}
          sensorType={sensorType}
          tankCapacityLitres={tankCapacityLitres}
          waterDepthCm={sensorType === 2 && isOnline && !sensorError && !sensorOffline
            ? computeWaterDepthCm({
                rawCm:        typeof liveRawCm === "number" ? liveRawCm : lastGoodRawCmRef.current,
                pct:          confirmedPct,
                tankHeightCm: info?.tankHeightCm,
                overflowCm:   info?.overflowCm,
                suctionCm:    info?.suctionCm,
              })
            : null}
          colorByLevel={colorByLevel}
        />
        {sensorOffline && (
          <div className="pointer-events-none absolute inset-0 flex items-start justify-center pt-2">
            <span className="rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-semibold px-2.5 py-1 shadow-sm">
              ⚠ Check Sensor
            </span>
          </div>
        )}
      </div>

      {/* Sensor type label */}
      <div className="flex items-center justify-between text-xs text-gray-400">
        <span>{sensorType === 1 ? "DIP" : sensorType === 2 ? "Ultrasonic" : "Sensor"}</span>
        {sensorError && <span className="text-purple-600 font-medium">Sensor Error</span>}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between mt-2 pt-2 border-t border-gray-100">
        <span className="text-xs text-gray-400">
          {formatTimestamp(live?.timestamp)}
        </span>
        <button
          onClick={() => sendRefreshCommand(deviceCode)}
          className="text-xs text-blue-600 hover:text-blue-800"
        >
          Refresh
        </button>
      </div>
    </div>
  );
}
