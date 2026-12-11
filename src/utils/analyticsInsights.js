// Shared analytics helpers used by both the full AnalyticsChart page and
// the lightweight DeviceAnalyticsModal that pops up from the dashboard
// chart icon. Keep these pure — no React, no Firebase. The modal can be
// reused anywhere a history array + tank capacity are available.

export const RANGES = {
  "1h":  { ms: 60 * 60000,         stepMs: 1 * 60000,       label: "Last 1 hour"   },
  "6h":  { ms: 6 * 60 * 60000,     stepMs: 5 * 60000,       label: "Last 6 hours"  },
  "12h": { ms: 12 * 60 * 60000,    stepMs: 10 * 60000,      label: "Last 12 hours" },
  "24h": { ms: 86400000,           stepMs: 15 * 60000,      label: "Last 24 hours" },
  "7d":  { ms: 7 * 86400000,       stepMs: 60 * 60000,      label: "Last 7 days"   },
  "30d": { ms: 30 * 86400000,      stepMs: 6 * 60 * 60000,  label: "Last 30 days"  },
};

// Event detection thresholds — two rules combined so we catch both
// fast motor-pump refills AND slow underground-tank autofills:
//
//   Fast refill = level rose >= 15% within 30 minutes (motor pump / tanker)
//   Slow refill = monotonic rise accumulating >= 15% over up to 2 hours
//                 with no drop >= 3% breaking the trend (autofill / borewell)
//   Drain       = level dropped >= 10% within 2 hours (household consumption)
//
// 15% threshold (down from 25%) catches partial top-ups that normal
// usage actually experiences. Monotonic check prevents sensor noise
// from being counted as a refill — a real fill rises consistently, a
// noisy sensor jumps around.
export const REFILL_PCT_THRESHOLD      = 15;
export const REFILL_MAX_DURATION_MS    = 30 * 60 * 1000;
export const SLOW_REFILL_DURATION_MS   = 2 * 60 * 60 * 1000;
export const SLOW_REFILL_MAX_DROP_PCT  = 3;    // how much a sensor can "jiggle" during a slow refill and still count as monotonic
export const DRAIN_PCT_THRESHOLD       = 10;
export const DRAIN_MAX_DURATION_MS     = 2 * 60 * 60 * 1000;
export const MIN_POINTS_FOR_INSIGHTS   = 5;

// Spike-detection thresholds. A "spike" is an unphysical short-lived
// sensor glitch that snaps up and back down (or vice versa) within a
// small time window — a real fill wouldn't drain again in 5 minutes.
// Firmware v21.1.0+ has its own rate-limiter (physically-impossible
// jump rejection), so these are the belt-and-suspenders cloud layer:
// catches spikes from older firmware AND any that squeak past the
// device filter.
//
// Detection rule: a value that jumps by SPIKE_JUMP_PCT or more,
// and returns to within SPIKE_RETURN_PCT of the pre-jump baseline
// within SPIKE_RETURN_ROWS subsequent rows, is a spike. Both the
// jump and the return are dropped from consumption/fill math.
export const SPIKE_JUMP_PCT       = 15;
export const SPIKE_RETURN_PCT     = 5;
export const SPIKE_RETURN_ROWS    = 5;
// If more than this fraction of rows are spikes, treat the sensor
// as too noisy to safely say "N KL consumed" or "tank fills at 4 AM"
// — we still show min/max and current level, but skip the
// consumption/refill event math entirely. Chose 50% so we degrade
// gracefully only when the sensor is genuinely broken; a normal
// stream of 5-10 spikes stays inside "normal" mode.
export const NOISY_RATIO_THRESHOLD = 0.5;

// Walk the history and identify spike indices. Each spike is a
// (startIdx, endIdx) pair — the rows from startIdx to endIdx-1
// inclusive are the "bad" ones (both the jump AND the return).
// Math should skip these rows and pretend the tank went directly
// from `startIdx - 1` to `endIdx` (the naturally-continuing value).
//
// Returns { spikeIndices: Set<int> } where Set contains every row
// index that should be dropped from math. Callers can also count
// `spikeIndices.size` to decide "too noisy?".
//
// sensorType: 2 = ultrasonic (continuous readings, spikes are
// real glitches). 1 = DIP (discrete probe steps — a 50→75 jump
// is one probe transition, NOT a spike). Anything other than
// ultrasonic returns an empty set — math runs unchanged.
export function detectSpikes(history, sensorType = 2) {
  const spikeIndices = new Set();
  if (sensorType !== 2) return { spikeIndices };   // DIP passes through
  if (history.length < 3) return { spikeIndices };

  let i = 0;
  while (i < history.length - 2) {
    const cur  = history[i].pct;
    if (cur == null) { i++; continue; }

    // Look ahead for a big jump within the next 1-2 rows.
    const next = history[i + 1].pct;
    if (next == null) { i++; continue; }
    const jumpDelta = next - cur;
    if (Math.abs(jumpDelta) < SPIKE_JUMP_PCT) { i++; continue; }

    // Big jump found. Look ahead SPIKE_RETURN_ROWS rows for a
    // return to the pre-jump baseline. If the value snaps back
    // → whole cluster (jump + intermediate rows + return row)
    // are marked as spike.
    let returnIdx = -1;
    for (let k = i + 2; k <= i + 1 + SPIKE_RETURN_ROWS && k < history.length; k++) {
      const v = history[k].pct;
      if (v == null) continue;
      if (Math.abs(v - cur) <= SPIKE_RETURN_PCT) {
        returnIdx = k;
        break;
      }
    }

    if (returnIdx !== -1) {
      // Confirmed spike — mark every row from i+1 to returnIdx-1
      // as bad. The `cur` (i) and the return row (returnIdx) are
      // treated as neighbours in downstream math.
      for (let k = i + 1; k < returnIdx; k++) {
        spikeIndices.add(k);
      }
      i = returnIdx;
      continue;
    }
    i++;
  }
  return { spikeIndices };
}

// Convenience — returns a new array with spike rows filtered out,
// preserving order. Used by calcLitres / generateInsights so the
// math sees a "physically plausible" version of the history.
// Same sensorType semantics as detectSpikes (DIP = no-op).
export function filterSpikesFromHistory(history, sensorType = 2) {
  const { spikeIndices } = detectSpikes(history, sensorType);
  if (spikeIndices.size === 0) return history;
  return history.filter((_, idx) => !spikeIndices.has(idx));
}

// Moving-average smoothing to hide fast sensor oscillation. Runs AFTER
// spike removal — the two filters are layered: spikes catch big-and-fast
// glitches (15%+ snap-back), smoothing catches the persistent low-amp
// bounce (e.g. 92↔100 flipping every 20 sec when tank sits at overflow).
//
// Uses a centered ±halfWindow average for every point that has neighbours
// on both sides. Points near the ends of the series fall back to a
// one-sided trailing average so the last N minutes of the chart don't
// look weird ("no future to average with" case). The output preserves
// the same length + timestamps as the input; only the `pct` value is
// replaced. Original values kept as `_rawPct` for optional overlay.
//
// Default 10-min window matches ultrasonic push cadence: fast enough
// that real refill events (usually 5+ min) still look sharp, wide
// enough to average out ~20-second oscillation. Both sensor types get
// this — DIP rarely oscillates but occasional adjacent-level jitter
// benefits too, and it's a no-op when the input is already smooth.
export const SMOOTHING_WINDOW_MS = 10 * 60 * 1000;

export function smoothHistory(history, windowMs = SMOOTHING_WINDOW_MS) {
  if (history.length < 3) return history;
  const halfWindow = windowMs / 2;
  const out = new Array(history.length);
  for (let i = 0; i < history.length; i++) {
    const t = history[i].ts;
    // Try centered window first
    let sum = 0, count = 0;
    for (let j = 0; j < history.length; j++) {
      const dt = history[j].ts - t;
      if (dt < -halfWindow) continue;
      if (dt >  halfWindow) break;
      const v = history[j].pct;
      if (v == null) continue;
      sum += v; count++;
    }
    // Fallback: if the window is one-sided (near start/end of series)
    // and produced <3 samples, widen to a trailing full-window average
    // so smoothed value still reflects a real trend, not just 1 point.
    if (count < 3) {
      sum = 0; count = 0;
      for (let j = 0; j < history.length; j++) {
        const dt = history[j].ts - t;
        if (dt > 0 || dt < -windowMs) continue;
        const v = history[j].pct;
        if (v == null) continue;
        sum += v; count++;
      }
    }
    const smoothed = count > 0 ? Math.round(sum / count) : history[i].pct;
    out[i] = { ...history[i], pct: smoothed, _rawPct: history[i].pct };
  }
  return out;
}

// One-call convenience: spike filter → smoothing. This is what
// analytics math and the default chart line should use. Raw view
// toggle bypasses this entirely and reads the untouched history.
export function cleanHistoryForAnalytics(history, sensorType = 2) {
  const spikeFree = filterSpikesFromHistory(history, sensorType);
  return smoothHistory(spikeFree);
}

// Sum of all upward and downward swings, scaled to tank capacity. Different
// from "net change" because a 75 → 100 → 50 day is 25% filled + 50% drained
// even though net is -25%.
//
// Applies BOTH cleaning layers by default: spike removal + moving-average
// smoothing. Spikes catch big-and-fast glitches; smoothing catches the
// persistent low-amplitude oscillation (e.g. 92↔100 flipping every 20 sec
// at overflow). Without smoothing this loop would double-count each bounce
// as ~2,720 L "refill" + "consumption" — a 20-min oscillation could log
// hundreds of KL that never actually moved.
//
// filterSpikes / smooth flags exist for debugging + admin only; default
// production path always cleans on both layers.
// Returns { filled, consumed, filledPct, consumedPct }. Litres figures
// are only meaningful when tankCapacity > 0; percentage figures always
// are. Tanks without capacity set should still show "moved 40% / 25%"
// instead of lying about it as "0% / 0%".
export function calcLitres(history, tankCapacity, { filterSpikes = true, smooth = true, sensorType = 2 } = {}) {
  if (history.length < 2) return { filled: 0, consumed: 0, filledPct: 0, consumedPct: 0 };
  let rows = filterSpikes ? filterSpikesFromHistory(history, sensorType) : history;
  if (smooth) rows = smoothHistory(rows);
  let filledPct = 0;
  let consumedPct = 0;
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1].pct ?? 0;
    const curr = rows[i].pct ?? 0;
    const delta = curr - prev;
    if (delta > 0) filledPct   += delta;
    else if (delta < 0) consumedPct += -delta;
  }
  const filled   = tankCapacity ? Math.round((filledPct   / 100) * tankCapacity) : 0;
  const consumed = tankCapacity ? Math.round((consumedPct / 100) * tankCapacity) : 0;
  return {
    filled,
    consumed,
    filledPct:   Math.round(filledPct),
    consumedPct: Math.round(consumedPct),
  };
}

// Walk history greedily looking for fast rises (refill) and steady drops
// (drain). Returns chronological event list — used to count and time-bucket
// pump runs and heavy-use hours.
export function detectEvents(history) {
  if (history.length < 2) return [];
  const events = [];
  let i = 0;
  while (i < history.length - 1) {
    const a = history[i];
    const aPct = a.pct ?? 0;

    // Fast refill: biggest rise within 30 min, must hit threshold.
    let fastBestDelta = 0;
    let fastBestIdx   = i + 1;
    let j = i + 1;
    while (j < history.length) {
      const b = history[j];
      const dt = b.ts - a.ts;
      if (dt > REFILL_MAX_DURATION_MS) break;
      const dp = (b.pct ?? 0) - aPct;
      if (dp > fastBestDelta) { fastBestDelta = dp; fastBestIdx = j; }
      j++;
    }
    if (fastBestDelta >= REFILL_PCT_THRESHOLD) {
      events.push({ type: "refill", startTs: a.ts, endTs: history[fastBestIdx].ts, pctDelta: fastBestDelta });
      i = fastBestIdx;
      continue;
    }

    // Slow refill: monotonic rise (allowing small jiggles) over up to 2h.
    // Track the running peak within the window; if net rise from the
    // starting point reaches threshold AND no single drop from the
    // running peak exceeds SLOW_REFILL_MAX_DROP_PCT, it counts.
    let slowPeak    = aPct;
    let slowPeakIdx = i;
    let slowOk      = true;
    let slowEndIdx  = i + 1;
    j = i + 1;
    while (j < history.length) {
      const b  = history[j];
      const dt = b.ts - a.ts;
      if (dt > SLOW_REFILL_DURATION_MS) break;
      const bPct = b.pct ?? 0;
      if (bPct > slowPeak) { slowPeak = bPct; slowPeakIdx = j; }
      if (slowPeak - bPct > SLOW_REFILL_MAX_DROP_PCT) { slowOk = false; break; }
      slowEndIdx = j;
      j++;
    }
    if (slowOk && (slowPeak - aPct) >= REFILL_PCT_THRESHOLD) {
      events.push({ type: "refill", startTs: a.ts, endTs: history[slowPeakIdx].ts, pctDelta: slowPeak - aPct, slow: true });
      i = slowPeakIdx;
      continue;
    }

    // Drain: biggest drop within 2h.
    let worstDelta = 0;
    let worstIdx = i + 1;
    j = i + 1;
    while (j < history.length) {
      const b = history[j];
      const dt = b.ts - a.ts;
      if (dt > DRAIN_MAX_DURATION_MS) break;
      const dp = (b.pct ?? 0) - aPct;
      if (dp < worstDelta) { worstDelta = dp; worstIdx = j; }
      j++;
    }
    if (-worstDelta >= DRAIN_PCT_THRESHOLD) {
      events.push({ type: "drain", startTs: a.ts, endTs: history[worstIdx].ts, pctDelta: worstDelta });
      i = worstIdx;
      continue;
    }

    i++;
  }
  return events;
}

export function formatHour(hour) {
  if (hour === 0) return "12 AM";
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return "12 PM";
  return `${hour - 12} PM`;
}

export function formatLitres(l) {
  if (l >= 1000000) return `${(l / 1000000).toFixed(2)} ML`;
  if (l >= 1000)    return `${(l / 1000).toFixed(1)} KL`;
  return `${Math.round(l)} L`;
}

function mode(arr) {
  if (arr.length === 0) return null;
  const counts = {};
  for (const v of arr) counts[v] = (counts[v] || 0) + 1;
  let best = null, bestCount = 0;
  for (const k in counts) {
    if (counts[k] > bestCount) { bestCount = counts[k]; best = parseInt(k); }
  }
  return best;
}

// Natural-language bullets summarising the history in the chosen range.
// Used both by the AnalyticsChart insights panel (Device Detail) and by
// the dashboard chart-icon popup.
//
// Now spike-aware: math runs on a filtered copy of history, and if
// too many spikes are detected the language is suppressed entirely
// (chart still shows raw truth so user can see the anomalies).
// Returns { bullets, noisy, spikeCount } — callers render the
// appropriate variant. Older callers using .bullets keep working.
export function generateInsights(history, tankCapacity, currentPct = null, sensorType = 2) {
  // Spike-detection pass — the "too noisy" gate. We compute this
  // BEFORE the sparse-data branch so even short spike-riddled
  // histories get the noisy warning instead of pretending things
  // were steady. For DIP (sensorType !== 2) detectSpikes returns
  // an empty set — probe transitions aren't glitches.
  const { spikeIndices } = detectSpikes(history, sensorType);
  const spikeCount = spikeIndices.size;
  const noisy = history.length > 0 && (spikeCount / history.length) > NOISY_RATIO_THRESHOLD;

  if (noisy) {
    // Heavy-spike mode — sensor is unreliable. Don't panic the
    // customer with warning banners; just quietly degrade to the
    // handful of facts we CAN still state honestly (extremes +
    // current). Refill/consumption math would be nonsense so it's
    // skipped. Disclaimer at the bottom (rendered by the caller)
    // still nudges toward flowmeters for accurate metering.
    const cleanRows = cleanHistoryForAnalytics(history, sensorType);
    const bullets = [];
    if (cleanRows.length > 0) {
      const pcts = cleanRows.map((h) => h.pct ?? 0);
      const lowest  = Math.min(...pcts);
      const highest = Math.max(...pcts);
      bullets.push(`📉 Lowest level: ${lowest}%   |   📈 Highest: ${highest}%`);
    }
    if (currentPct != null) {
      bullets.push(`✓ Current tank level: ${currentPct}%`);
      if (tankCapacity > 0) {
        bullets.push(`💧 Volume held right now: ${formatLitres((currentPct / 100) * tankCapacity)}`);
      }
    }
    if (bullets.length === 0) {
      bullets.push("Tank status unavailable right now.");
    }
    return { enough: true, bullets, noisy: true, spikeCount };
  }

  // Use spike-filtered + smoothed history for all downstream math and
  // language. Raw `history` stays intact for the chart itself when the
  // user toggles "Actual values". Smoothing hides sensor oscillation
  // (e.g. 92↔100 flipping at overflow) that would otherwise double-count
  // as fake refills + consumption in the KL totals.
  const cleanHistory = cleanHistoryForAnalytics(history, sensorType);

  // Sparse-data path — a range with 0-4 entries means the tank stayed
  // mostly steady. Frame it as tank status — never expose "N readings"
  // or "sparse history" to the customer.
  if (cleanHistory.length < MIN_POINTS_FOR_INSIGHTS) {
    const bullets = [];
    if (history.length === 0) {
      // Zero entries in this window — could be a brand new device, or
      // a device that was steady from before. Don't claim "steady
      // throughout the period" (misleading if device is new). Just
      // report the current level as a live snapshot.
      if (currentPct != null) {
        bullets.push(`✓ Current tank level: ${currentPct}%`);
        if (tankCapacity > 0) {
          bullets.push(`💧 Volume held right now: ${formatLitres((currentPct / 100) * tankCapacity)}`);
        }
      }
      bullets.push("ℹ No refills or heavy usage detected in this window yet");
    } else if (history.length === 1) {
      const only = history[0];
      const pct  = only.pct ?? 0;
      bullets.push(`✓ Tank has stayed steady at ${pct}%`);
      if (tankCapacity > 0) {
        bullets.push(`💧 Volume held: ${formatLitres((pct / 100) * tankCapacity)}`);
      }
      bullets.push("ℹ No refills or heavy usage detected in this window");
    } else {
      // 2-4 changes — partial story. Show what we DO know.
      const pcts = cleanHistory.map((h) => h.pct ?? 0);
      const lowest = Math.min(...pcts);
      const highest = Math.max(...pcts);
      const totals = calcLitres(cleanHistory, tankCapacity, { filterSpikes: false, smooth: false });
      if (tankCapacity > 0) {
        if (totals.filled   > 0) bullets.push(`💧 Refilled ${formatLitres(totals.filled)} in this period`);
        if (totals.consumed > 0) bullets.push(`🚰 Consumed ${formatLitres(totals.consumed)} in this period`);
      } else {
        if (totals.filledPct   > 0) bullets.push(`💧 Filled ${totals.filledPct}% worth of tank levels`);
        if (totals.consumedPct > 0) bullets.push(`🚰 Drained ${totals.consumedPct}% worth of tank levels`);
      }
      bullets.push(`📉 Lowest level: ${lowest}%   |   📈 Highest: ${highest}%`);
      bullets.push("ℹ Tank was mostly steady during this period");
    }
    return { enough: true, bullets, noisy: false, spikeCount };
  }

  const bullets = [];
  // `cleanHistory` already has spikes removed — pass filterSpikes:false
  // to avoid a second (redundant) filter pass inside calcLitres.
  const totals = calcLitres(cleanHistory, tankCapacity, { filterSpikes: false, smooth: false });

  // Litres when capacity is set, percentages when it isn't. Hide the
  // bullet entirely if the value is 0 — "Filled 0%" tells the user
  // nothing except "nothing moved net", which the chart already shows.
  if (tankCapacity > 0) {
    if (totals.filled   > 0) bullets.push(`💧 Refilled ${formatLitres(totals.filled)} in this period`);
    if (totals.consumed > 0) bullets.push(`🚰 Consumed ${formatLitres(totals.consumed)} in this period`);
  } else {
    if (totals.filledPct   > 0) bullets.push(`💧 Filled ${totals.filledPct}% worth of tank levels`);
    if (totals.consumedPct > 0) bullets.push(`🚰 Drained ${totals.consumedPct}% worth of tank levels`);
  }

  const spanMs = cleanHistory[cleanHistory.length - 1].ts - cleanHistory[0].ts;
  const hours = Math.max(1, spanMs / (60 * 60 * 1000));
  const days  = Math.max(1, spanMs / 86400000);
  // Hourly average — only meaningful when capacity is known.
  if (tankCapacity > 0 && totals.consumed > 0) {
    bullets.push(`⚡ Hourly average consumption: ${formatLitres(totals.consumed / hours)}`);
  }
  if (tankCapacity > 0 && days >= 1) {
    bullets.push(`📅 Daily average consumption: ${formatLitres(totals.consumed / days)}`);
  }

  const events = detectEvents(cleanHistory);
  const refills = events.filter((e) => e.type === "refill");
  const drains  = events.filter((e) => e.type === "drain");

  // A "refill event" = sustained rise of 15% or more (fast or slow).
  // Small top-ups below that threshold don't count; they're visible in
  // the chart but noisy to flag individually.
  if (refills.length > 0) {
    bullets.push(`🔁 ${refills.length} refill event${refills.length > 1 ? "s" : ""} (rise ≥ 15%)`);
    const refillHours = refills.map((e) => new Date(e.startTs).getHours());
    const refillPeak = mode(refillHours);
    if (refillPeak != null) bullets.push(`⏰ Tank usually fills around ${formatHour(refillPeak)}`);
  } else {
    bullets.push(`🔁 No major refills (rise ≥ 15%) in this window`);
  }

  if (drains.length > 0) {
    const drainHours = drains.map((e) => new Date(e.startTs).getHours());
    const drainPeak = mode(drainHours);
    if (drainPeak != null) bullets.push(`🔥 Heaviest use around ${formatHour(drainPeak)}`);
  }

  const pcts = cleanHistory.map((h) => h.pct ?? 0);
  const lowest  = Math.min(...pcts);
  const highest = Math.max(...pcts);
  bullets.push(`📉 Lowest level reached: ${lowest}%   |   📈 Highest: ${highest}%`);

  let longestDry = 0;
  let dryStart = null;
  for (const h of cleanHistory) {
    if ((h.pct ?? 100) === 0) {
      if (dryStart == null) dryStart = h.ts;
      longestDry = Math.max(longestDry, h.ts - dryStart);
    } else {
      dryStart = null;
    }
  }
  if (longestDry > 60 * 60 * 1000) {
    const dryHrs = (longestDry / (60 * 60 * 1000)).toFixed(1);
    bullets.push(`⚠ Longest dry stretch: ${dryHrs} hours at 0%`);
  }

  return { enough: true, bullets, noisy: false, spikeCount };
}
