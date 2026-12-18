import SensorCard from "./SensorCard";
import ValveCard from "./ValveCard";
import MotorCard from "./MotorCard";
import PumpCard from "./PumpCard";
import PumpProbeCard from "./PumpProbeCard";

// deviceClass: 1=valve, 2=sensor, 3=motor, 4=pump (panel controller),
//              "senseflowstandard"=tank controller
export default function DeviceCard({ deviceCode, deviceName, live, info, catalog, isOnline, lastCleanedAt, cleanIntervalDays, tankCapacityLitres, alertLowPct, alertHighPct, valveAlertOpenHours, valveAlertClosedHours, onOpenAnalytics, colorByLevel }) {
  const deviceClass = info?.deviceClass ?? catalog?.deviceClass ?? 2;

  const props = { deviceCode, deviceName, live, info, catalog, isOnline, lastCleanedAt, cleanIntervalDays, tankCapacityLitres, alertLowPct, alertHighPct, valveAlertOpenHours, valveAlertClosedHours, onOpenAnalytics, colorByLevel };

  // SenseFlow Standard — use MotorCard if present, otherwise SensorCard with level info
  if (deviceClass === "senseflowstandard") {
    const sfsLive = live ? { ...live, confirmedPct: live.levelPct, stateVal: live.motorState ? 1 : 0 } : live;
    return <SensorCard {...props} live={sfsLive} />;
  }

  switch (deviceClass) {
    case 1:
      return <ValveCard {...props} />;
    case 3:
      return <MotorCard {...props} />;
    case 4: {
      // Probe panels self-identify via /info/panelVariant = "probe"
      // (firmware v117.0.18+). Older ultrasonic panels omit the field,
      // and older probe panels pre-v117.0.18 also omit it — those fall
      // through to the default PumpCard, which still renders correctly
      // for probes (just without the probe-dot indicators + discrete
      // state label). catalog.panelVariant is honoured as a fallback so
      // an operator can force-flip a device from the admin UI without
      // waiting for the firmware upgrade.
      const panelVariant = info?.panelVariant ?? catalog?.panelVariant;
      return panelVariant === "probe"
        ? <PumpProbeCard {...props} />
        : <PumpCard {...props} />;
    }
    case 2:
    default:
      return <SensorCard {...props} />;
  }
}
