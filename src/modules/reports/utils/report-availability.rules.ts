import { stationStatus } from "@/modules/monitoring/services/station-status.js";
import type {
  AvailabilitySummary,
  StationAvailabilityItem,
} from "@/modules/reports/types/report.type.js";

export type TimeInterval = {
  startMs: number;
  endMs: number;
};

export type StationAvailabilitySource = {
  id: number;
  name: string;
  property_id: number;
  property_name: string;
  last_communication_at: string | null;
  active_alerts: number;
};

export type StationOccurrenceSource = {
  id: number;
  station_id: number;
  type: "COMMUNICATION_FAILURE" | "OUT_OF_RANGE";
  status: "OPEN" | "RESOLVED";
  detected_at: string;
  resolved_at: string | null;
};

export type StationAlertIntervalSource = {
  id: number;
  station_id: number;
  triggered_at: string;
  acknowledged_at: string | null;
};

function parseUtcTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

/** Clamps and merges overlapping [startMs, endMs] intervals into sorted disjoint intervals. */
export function mergeIntervals(
  intervals: readonly TimeInterval[],
  windowStartMs: number,
  windowEndMs: number,
): TimeInterval[] {
  if (windowEndMs <= windowStartMs) {
    return [];
  }

  const clamped = intervals
    .map((interval) => ({
      startMs: Math.max(windowStartMs, interval.startMs),
      endMs: Math.min(windowEndMs, interval.endMs),
    }))
    .filter((interval) => interval.endMs > interval.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  if (clamped.length === 0) {
    return [];
  }

  const merged: TimeInterval[] = [{ ...clamped[0]! }];
  for (let i = 1; i < clamped.length; i += 1) {
    const current = clamped[i]!;
    const last = merged[merged.length - 1]!;
    if (current.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, current.endMs);
    } else {
      merged.push({ ...current });
    }
  }

  return merged;
}

/** Sums total milliseconds covered by disjoint intervals. */
export function sumIntervalsMs(intervals: readonly TimeInterval[]): number {
  return intervals.reduce(
    (total, interval) => total + Math.max(0, interval.endMs - interval.startMs),
    0,
  );
}

/** Subtracts excluded intervals (e.g. offline) from target intervals (e.g. alert). */
export function subtractIntervals(
  targets: readonly TimeInterval[],
  excluded: readonly TimeInterval[],
): TimeInterval[] {
  if (targets.length === 0 || excluded.length === 0) {
    return targets.map((item) => ({ ...item }));
  }

  let remaining: TimeInterval[] = targets.map((item) => ({ ...item }));

  for (const ex of excluded) {
    const next: TimeInterval[] = [];
    for (const seg of remaining) {
      if (ex.endMs <= seg.startMs || ex.startMs >= seg.endMs) {
        next.push(seg);
        continue;
      }
      if (ex.startMs > seg.startMs) {
        next.push({ startMs: seg.startMs, endMs: ex.startMs });
      }
      if (ex.endMs < seg.endMs) {
        next.push({ startMs: ex.endMs, endMs: seg.endMs });
      }
    }
    remaining = next;
    if (remaining.length === 0) break;
  }

  return remaining;
}

function roundTwoDecimals(value: number): number {
  return Number(value.toFixed(2));
}

/** Computes operational availability and health metrics for a single station over [periodStart, periodEnd]. */
export function computeStationAvailability(params: {
  station: StationAvailabilitySource;
  totalReadings: number;
  occurrences: readonly StationOccurrenceSource[];
  alertIntervals: readonly StationAlertIntervalSource[];
  periodStart: Date;
  periodEnd: Date;
  referenceNow: Date;
  offlineThresholdMinutes: number;
}): StationAvailabilityItem {
  const {
    station,
    totalReadings,
    occurrences,
    alertIntervals,
    periodStart,
    periodEnd,
    referenceNow,
    offlineThresholdMinutes,
  } = params;

  const windowStartMs = periodStart.getTime();
  const windowEndMs = periodEnd.getTime();
  const totalMs = Math.max(0, windowEndMs - windowStartMs);

  const lastCommMs = parseUtcTimestamp(station.last_communication_at);
  const lastCommDate = lastCommMs !== null ? new Date(lastCommMs) : null;

  const communicationFailures = occurrences.filter(
    (occ) => occ.type === "COMMUNICATION_FAILURE",
  );
  const outOfRangeOccurrences = occurrences.filter(
    (occ) => occ.type === "OUT_OF_RANGE",
  );

  const rawOfflineIntervals: TimeInterval[] = [];
  for (const failure of communicationFailures) {
    const startMs = parseUtcTimestamp(failure.detected_at);
    if (startMs === null) continue;
    const endMs = parseUtcTimestamp(failure.resolved_at) ?? windowEndMs;
    rawOfflineIntervals.push({ startMs, endMs });
  }

  let offlineIntervals = mergeIntervals(
    rawOfflineIntervals,
    windowStartMs,
    windowEndMs,
  );

  // If the station has no readings in the period, no communication failure records,
  // and has never communicated (or last communicated before the period), treat the period as offline.
  if (
    offlineIntervals.length === 0 &&
    totalReadings === 0 &&
    (lastCommMs === null || lastCommMs < windowStartMs) &&
    totalMs > 0
  ) {
    offlineIntervals = [{ startMs: windowStartMs, endMs: windowEndMs }];
  }

  const rawAlertIntervals: TimeInterval[] = [];
  for (const alert of alertIntervals) {
    const startMs = parseUtcTimestamp(alert.triggered_at);
    if (startMs === null) continue;
    const endMs = parseUtcTimestamp(alert.acknowledged_at) ?? windowEndMs;
    rawAlertIntervals.push({ startMs, endMs });
  }

  const mergedAlertIntervals = mergeIntervals(
    rawAlertIntervals,
    windowStartMs,
    windowEndMs,
  );
  const effectiveAlertIntervals = subtractIntervals(
    mergedAlertIntervals,
    offlineIntervals,
  );

  const offlineMs = sumIntervalsMs(offlineIntervals);
  const alertMs = sumIntervalsMs(effectiveAlertIntervals);
  const onlineMs = Math.max(0, totalMs - offlineMs - alertMs);

  const offlineMinutes = roundTwoDecimals(offlineMs / 60_000);
  const alertMinutes = roundTwoDecimals(alertMs / 60_000);
  const onlineMinutes = roundTwoDecimals(onlineMs / 60_000);

  let offlinePercentage = 0;
  let alertPercentage = 0;
  let onlinePercentage = 0;

  if (totalMs > 0) {
    offlinePercentage = roundTwoDecimals((offlineMs / totalMs) * 100);
    alertPercentage = roundTwoDecimals((alertMs / totalMs) * 100);
    onlinePercentage = roundTwoDecimals(
      Math.max(0, 100 - offlinePercentage - alertPercentage),
    );
  }

  const currentStatus = stationStatus(
    lastCommDate,
    station.active_alerts,
    referenceNow,
    offlineThresholdMinutes,
  );

  return {
    station_id: station.id,
    station_name: station.name,
    property_id: station.property_id,
    property_name: station.property_name,
    current_status: currentStatus,
    last_communication_at: station.last_communication_at,
    total_readings: totalReadings,
    total_occurrences: occurrences.length,
    communication_failures: communicationFailures.length,
    out_of_range_occurrences: outOfRangeOccurrences.length,
    total_alerts: alertIntervals.length,
    online_minutes: onlineMinutes,
    offline_minutes: offlineMinutes,
    alert_minutes: alertMinutes,
    online_percentage: onlinePercentage,
    offline_percentage: offlinePercentage,
    alert_percentage: alertPercentage,
  };
}

/** Aggregates summary indicators across all evaluated stations. */
export function computeAvailabilitySummary(
  items: readonly StationAvailabilityItem[],
): AvailabilitySummary {
  const totalStations = items.length;
  if (totalStations === 0) {
    return {
      total_stations: 0,
      online_stations: 0,
      offline_stations: 0,
      alert_stations: 0,
      avg_online_percentage: 0,
      total_readings: 0,
      total_occurrences: 0,
    };
  }

  let onlineStations = 0;
  let offlineStations = 0;
  let alertStations = 0;
  let onlinePercentageSum = 0;
  let totalReadings = 0;
  let totalOccurrences = 0;

  for (const item of items) {
    if (item.current_status === "Online") onlineStations += 1;
    else if (item.current_status === "Offline") offlineStations += 1;
    else alertStations += 1;

    onlinePercentageSum += item.online_percentage;
    totalReadings += item.total_readings;
    totalOccurrences += item.total_occurrences;
  }

  return {
    total_stations: totalStations,
    online_stations: onlineStations,
    offline_stations: offlineStations,
    alert_stations: alertStations,
    avg_online_percentage: roundTwoDecimals(
      onlinePercentageSum / totalStations,
    ),
    total_readings: totalReadings,
    total_occurrences: totalOccurrences,
  };
}
