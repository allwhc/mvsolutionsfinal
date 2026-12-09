// Owner → devices CSV export. Snapshot of which orgs + individuals
// own which devices right now. Written specifically to support the
// 2026-12 ownership rewrite — super-admin pulls a "before" snapshot
// just before deploying the breaking change, pulls an "after" snapshot
// right after, diffs the two in Excel to confirm nothing unexpected
// moved. Routine use: periodic export to reconcile against spreadsheets.
//
// Owner-centric layout: two labelled sections in one file, one row per
// owner (org OR individual), with the list of attached deviceIds as a
// semicolon-joined cell. Keeps the file compact + readable in Excel
// (a wide-row-per-owner beats a narrow-row-per-attachment for the
// "scan the whole fleet in one view" use case super-admin has here).
//
// All data comes from already-loaded state in AdminDevices (orgs,
// orgsMap, deviceOrgMap, usersMap, registered). Zero Firestore reads
// at export time.

function csvEscape(v) {
  if (v == null) return "";
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function fmtTimestamp(ts) {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : (ts instanceof Date ? ts : new Date(ts));
  if (isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  // Local IST offset — users are in India.
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())} ${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`;
}

// Build the CSV blob + suggested filename. Inputs are the same maps
// AdminDevices already loads at mount; no extra fetches.
//
//   registered    — array from getAllDevices() (deviceCatalog docs)
//   orgs          — array from getAllOrgs()
//   users         — array from getAllUsers()
//   deviceOrgMap  — { deviceCode -> orgId } reverse map (built at load)
//
// Returns { blob, filename }.
export function buildOwnerDeviceCsv({ registered, orgs, users, deviceOrgMap }) {
  const lines = [];

  // Timestamp header line (plain, not CSV field) so Excel preserves it.
  const now = fmtTimestamp(Date.now());
  lines.push(`# SenseFlow owner-device snapshot  |  Generated ${now} IST`);
  lines.push(`# Total devices: ${registered.length}  |  Orgs: ${orgs.length}  |  Users: ${users.length}`);
  lines.push("");

  // ── Section 1: Organisations ─────────────────────────────────────
  lines.push("## ORGANISATIONS");
  lines.push(["orgId", "orgName", "deviceCount", "deviceIds", "memberCount", "isActive", "subscriptionEnd"].map(csvEscape).join(","));

  // Group devices by orgId using deviceOrgMap (the reverse lookup).
  const byOrg = {};
  for (const d of registered) {
    const orgId = deviceOrgMap[d.deviceCode] || null;
    if (!orgId) continue;
    (byOrg[orgId] = byOrg[orgId] || []).push(d.deviceCode);
  }

  const orgsSorted = [...orgs].sort((a, b) => (a.name || a.orgId || "").localeCompare(b.name || b.orgId || ""));
  for (const o of orgsSorted) {
    const codes = byOrg[o.orgId] || [];
    lines.push([
      o.orgId,
      o.name || "",
      codes.length,
      codes.join(";"),                                   // semicolon-joined so Excel keeps it in one cell
      o.memberCount ?? "",
      o.isActive === false ? "false" : "true",
      o.subscriptionEnd || "",
    ].map(csvEscape).join(","));
  }

  lines.push("");
  lines.push("");

  // ── Section 2: Individual users ──────────────────────────────────
  // Only users with role "individual" (not orgAdmin/orgMember — their
  // devices are reflected in the org section above via attachment).
  lines.push("## INDIVIDUAL USERS");
  lines.push(["uid", "name", "email", "deviceCount", "deviceIds", "isActive", "subscriptionEnd"].map(csvEscape).join(","));

  const indivUsers = users
    .filter((u) => u.role === "individual")
    .sort((a, b) => (a.displayName || a.email || "").localeCompare(b.displayName || b.email || ""));

  // For each individual, their devices = devices in registered where
  // ownerUid === uid. Not using subscriptions collection here because we
  // want ownership-level view, not "all tanks I can see".
  for (const u of indivUsers) {
    const codes = registered.filter((d) => d.ownerUid === u.uid).map((d) => d.deviceCode);
    lines.push([
      u.uid,
      u.displayName || "",
      u.email || "",
      codes.length,
      codes.join(";"),
      u.isActive === false ? "false" : "true",
      u.subscriptionEnd || "",
    ].map(csvEscape).join(","));
  }

  lines.push("");
  lines.push("");

  // ── Section 3: Unowned / unassigned devices (devices in catalog but
  // not in any org AND no individual ownerUid). Useful to spot
  // ghost devices registered but never claimed.
  lines.push("## UNOWNED DEVICES");
  lines.push(["deviceCode", "deviceName", "deviceClass", "firmwareVersion", "createdAt"].map(csvEscape).join(","));

  const unowned = registered.filter((d) => {
    const inOrg = !!deviceOrgMap[d.deviceCode];
    const hasOwner = !!d.ownerUid;
    return !inOrg && !hasOwner;
  });
  for (const d of unowned) {
    lines.push([
      d.deviceCode,
      d.deviceName || "",
      d.deviceClass ?? "",
      d.firmwareVersion || "",
      fmtTimestamp(d.createdAt),
    ].map(csvEscape).join(","));
  }

  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });

  // Filename: owner_device_snapshot_<yyyymmdd_HHMM>.csv
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  const filename = `owner_device_snapshot_${stamp}.csv`;

  return { blob, filename };
}

// Convenience helper to trigger the download from a React component.
export function downloadOwnerDeviceCsv(args) {
  const { blob, filename } = buildOwnerDeviceCsv(args);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return filename;
}
