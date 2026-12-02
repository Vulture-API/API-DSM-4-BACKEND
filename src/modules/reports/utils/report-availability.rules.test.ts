import { describe, expect, it } from "vitest";

import {
  computeAvailabilitySummary,
  computeStationAvailability,
  mergeIntervals,
  subtractIntervals,
  sumIntervalsMs,
} from "@/modules/reports/utils/report-availability.rules.js";

describe("report-availability.rules", () => {
  const periodStart = new Date("2026-10-01T00:00:00.000Z");
  const periodEnd = new Date("2026-10-01T10:00:00.000Z"); // 600 minutes
  const referenceNow = new Date("2026-10-01T10:00:00.000Z");

  it("mescla intervalos sobrepostos e limita à janela selecionada", () => {
    const merged = mergeIntervals(
      [
        {
          startMs: new Date("2026-09-30T23:00:00.000Z").getTime(),
          endMs: new Date("2026-10-01T02:00:00.000Z").getTime(),
        },
        {
          startMs: new Date("2026-10-01T01:00:00.000Z").getTime(),
          endMs: new Date("2026-10-01T03:00:00.000Z").getTime(),
        },
      ],
      periodStart.getTime(),
      periodEnd.getTime(),
    );

    expect(merged).toHaveLength(1);
    expect(sumIntervalsMs(merged) / 60_000).toBe(180);
  });

  it("subtrai intervalos offline dos intervalos de alerta mantendo precedência", () => {
    const remaining = subtractIntervals(
      [{ startMs: 100, endMs: 500 }],
      [{ startMs: 200, endMs: 350 }],
    );

    expect(remaining).toEqual([
      { startMs: 100, endMs: 200 },
      { startMs: 350, endMs: 500 },
    ]);
  });

  it("calcula 100% Online quando estação possui leituras e nenhuma falha ou alerta", () => {
    const result = computeStationAvailability({
      station: {
        id: 1,
        name: "Estação Alpha",
        property_id: 10,
        property_name: "Fazenda Sul",
        last_communication_at: "2026-10-01T09:55:00.000Z",
        active_alerts: 0,
      },
      totalReadings: 120,
      occurrences: [],
      alertIntervals: [],
      periodStart,
      periodEnd,
      referenceNow,
      offlineThresholdMinutes: 15,
    });

    expect(result).toMatchObject({
      station_id: 1,
      current_status: "Online",
      total_readings: 120,
      total_occurrences: 0,
      online_minutes: 600,
      offline_minutes: 0,
      alert_minutes: 0,
      online_percentage: 100,
      offline_percentage: 0,
      alert_percentage: 0,
    });
  });

  it("calcula 100% Offline quando estação nunca comunicou e não possui leituras", () => {
    const result = computeStationAvailability({
      station: {
        id: 2,
        name: "Estação Sem Sinal",
        property_id: 10,
        property_name: "Fazenda Sul",
        last_communication_at: null,
        active_alerts: 0,
      },
      totalReadings: 0,
      occurrences: [],
      alertIntervals: [],
      periodStart,
      periodEnd,
      referenceNow,
      offlineThresholdMinutes: 15,
    });

    expect(result).toMatchObject({
      station_id: 2,
      current_status: "Offline",
      last_communication_at: null,
      total_readings: 0,
      online_minutes: 0,
      offline_minutes: 600,
      alert_minutes: 0,
      online_percentage: 0,
      offline_percentage: 100,
      alert_percentage: 0,
    });
  });

  it("consolida percentuais de Online, Offline e Com Alerta respeitando precedência de Offline", () => {
    // 10h = 600 min total
    // Offline: 01:00..04:00 (180 min = 30%)
    // Alerta: 03:00..06:00 (180 min bruto, mas 03:00..04:00 sobrepõe offline -> 120 min = 20%)
    // Online: restante 300 min = 50%
    const result = computeStationAvailability({
      station: {
        id: 3,
        name: "Estação Mista",
        property_id: 10,
        property_name: "Fazenda Sul",
        last_communication_at: "2026-10-01T09:58:00.000Z",
        active_alerts: 1,
      },
      totalReadings: 45,
      occurrences: [
        {
          id: 11,
          station_id: 3,
          type: "COMMUNICATION_FAILURE",
          status: "RESOLVED",
          detected_at: "2026-10-01T01:00:00.000Z",
          resolved_at: "2026-10-01T04:00:00.000Z",
        },
        {
          id: 12,
          station_id: 3,
          type: "OUT_OF_RANGE",
          status: "OPEN",
          detected_at: "2026-10-01T05:00:00.000Z",
          resolved_at: null,
        },
      ],
      alertIntervals: [
        {
          id: 21,
          station_id: 3,
          triggered_at: "2026-10-01T03:00:00.000Z",
          acknowledged_at: "2026-10-01T06:00:00.000Z",
        },
      ],
      periodStart,
      periodEnd,
      referenceNow,
      offlineThresholdMinutes: 15,
    });

    expect(result).toMatchObject({
      current_status: "Com alerta",
      total_readings: 45,
      total_occurrences: 2,
      communication_failures: 1,
      out_of_range_occurrences: 1,
      total_alerts: 1,
      offline_minutes: 180,
      alert_minutes: 120,
      online_minutes: 300,
      offline_percentage: 30,
      alert_percentage: 20,
      online_percentage: 50,
    });
  });

  it("agrega o resumo geral incluindo cenário vazio sem erro", () => {
    expect(computeAvailabilitySummary([])).toEqual({
      total_stations: 0,
      online_stations: 0,
      offline_stations: 0,
      alert_stations: 0,
      avg_online_percentage: 0,
      total_readings: 0,
      total_occurrences: 0,
    });

    const s1 = computeStationAvailability({
      station: {
        id: 1,
        name: "A",
        property_id: 1,
        property_name: "P",
        last_communication_at: "2026-10-01T09:58:00.000Z",
        active_alerts: 0,
      },
      totalReadings: 10,
      occurrences: [],
      alertIntervals: [],
      periodStart,
      periodEnd,
      referenceNow,
      offlineThresholdMinutes: 15,
    });

    const s2 = computeStationAvailability({
      station: {
        id: 2,
        name: "B",
        property_id: 1,
        property_name: "P",
        last_communication_at: null,
        active_alerts: 0,
      },
      totalReadings: 0,
      occurrences: [],
      alertIntervals: [],
      periodStart,
      periodEnd,
      referenceNow,
      offlineThresholdMinutes: 15,
    });

    expect(computeAvailabilitySummary([s1, s2])).toEqual({
      total_stations: 2,
      online_stations: 1,
      offline_stations: 1,
      alert_stations: 0,
      avg_online_percentage: 50,
      total_readings: 10,
      total_occurrences: 0,
    });
  });
});
