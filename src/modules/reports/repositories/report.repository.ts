import {
  filterReportAlerts,
  filterReportReadings,
} from "@/modules/reports/utils/report-filter.rules.js";

export type ReportStationInfo = {
  id: number;
  name: string;
  latitude: number | null;
  longitude: number | null;
  property_id: number;
  property_name: string;
  last_communication_at?: string | null;
  active_alerts?: number;
};

export type ReportAvailabilityStationRow = {
  id: number;
  name: string;
  property_id: number;
  property_name: string;
  last_communication_at: string | null;
  active_alerts: number;
};

export type ReportStationReadingCountRow = {
  station_id: number;
  total_readings: number;
};

export type ReportOccurrenceRow = {
  id: number;
  station_id: number;
  type: "COMMUNICATION_FAILURE" | "OUT_OF_RANGE";
  status: "OPEN" | "RESOLVED";
  detected_at: string;
  resolved_at: string | null;
};

export type ReportAlertIntervalRow = {
  id: number;
  station_id: number;
  triggered_at: string;
  acknowledged_at: string | null;
};

export type ReportPropertyInfo = {
  id: number;
  name: string;
};

export type ReportReadingRow = {
  id: number;
  station_id?: number;
  sensor_id: number;
  sensor_type_id: number;
  sensor_type: string;
  unit_of_measure: string;
  value: number;
  unix_time: number;
  data_consistent: boolean;
};

export type ReportAlertRow = {
  id: number;
  station_id: number;
  station_name: string;
  sensor_id: number;
  sensor_type: string;
  unit_of_measure: string;
  rule_name: string;
  condition: string;
  threshold_value: number;
  reading_value: number;
  triggered_at: string;
  status: "pending" | "acknowledged";
};

export type ReportForecastRow = {
  date: string;
  temperature_max: number | null;
  temperature_min: number | null;
  precipitation_mm: number | null;
  precipitation_probability: number | null;
  wind_speed_max_kmh: number | null;
  weather_code: number | null;
};

export type ReportQueryFilters = {
  station_id?: number | undefined;
  property_id?: number | undefined;
  from_unix: number;
  to_unix: number;
};

export type ReportAlertFilters = {
  station_id?: number | undefined;
  property_id?: number | undefined;
  from_date: Date;
  to_date: Date;
};

export type ReportForecastQuery = {
  station_id: number;
  latitude: number;
  longitude: number;
  days: number;
};

export type ReportScopeFilters = {
  station_id?: number | undefined;
  property_id?: number | undefined;
};

export interface ReportRepository {
  getStationInfo(stationId: number): Promise<ReportStationInfo | null>;
  getPropertyInfo(propertyId: number): Promise<ReportPropertyInfo | null>;
  getReadings(filters: ReportQueryFilters): Promise<ReportReadingRow[]>;
  getAlerts(filters: ReportAlertFilters): Promise<ReportAlertRow[]>;
  getForecast(
    query: ReportForecastQuery,
  ): Promise<{ source: string; days: ReportForecastRow[] }>;
  getStationsForAvailability(
    filters: ReportScopeFilters,
  ): Promise<ReportAvailabilityStationRow[]>;
  getStationReadingCounts(
    filters: ReportQueryFilters,
  ): Promise<ReportStationReadingCountRow[]>;
  getStationOccurrences(
    filters: ReportAlertFilters,
  ): Promise<ReportOccurrenceRow[]>;
  getStationAlertIntervals(
    filters: ReportAlertFilters,
  ): Promise<ReportAlertIntervalRow[]>;
}

export class InMemoryReportRepository implements ReportRepository {
  public stations: ReportStationInfo[] = [];
  public properties: ReportPropertyInfo[] = [];
  public readings: ReportReadingRow[] = [];
  public alerts: ReportAlertRow[] = [];
  public occurrences: ReportOccurrenceRow[] = [];
  public alertIntervals: ReportAlertIntervalRow[] = [];
  public forecastDays: ReportForecastRow[] = [];
  public forecastSource: string = "Open-Meteo";

  async getStationInfo(stationId: number): Promise<ReportStationInfo | null> {
    return this.stations.find((s) => s.id === stationId) ?? null;
  }

  async getPropertyInfo(
    propertyId: number,
  ): Promise<ReportPropertyInfo | null> {
    return this.properties.find((p) => p.id === propertyId) ?? null;
  }

  async getReadings(filters: ReportQueryFilters): Promise<ReportReadingRow[]> {
    return filterReportReadings(this.readings, filters, this.stations);
  }

  async getAlerts(filters: ReportAlertFilters): Promise<ReportAlertRow[]> {
    return filterReportAlerts(this.alerts, filters, this.stations);
  }

  async getForecast(
    query: ReportForecastQuery,
  ): Promise<{ source: string; days: ReportForecastRow[] }> {
    return {
      source: this.forecastSource,
      days: this.forecastDays.slice(0, query.days),
    };
  }

  async getStationsForAvailability(
    filters: ReportScopeFilters,
  ): Promise<ReportAvailabilityStationRow[]> {
    return this.stations
      .filter((station) => {
        if (
          filters.station_id !== undefined &&
          station.id !== filters.station_id
        ) {
          return false;
        }
        if (
          filters.property_id !== undefined &&
          station.property_id !== filters.property_id
        ) {
          return false;
        }
        return true;
      })
      .map((station) => ({
        id: station.id,
        name: station.name,
        property_id: station.property_id,
        property_name: station.property_name,
        last_communication_at: station.last_communication_at ?? null,
        active_alerts: station.active_alerts ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  }

  async getStationReadingCounts(
    filters: ReportQueryFilters,
  ): Promise<ReportStationReadingCountRow[]> {
    const filtered = filterReportReadings(
      this.readings,
      filters,
      this.stations,
    );
    const counts = new Map<number, number>();
    for (const reading of filtered) {
      if (reading.station_id === undefined) continue;
      counts.set(reading.station_id, (counts.get(reading.station_id) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([station_id, total_readings]) => ({
      station_id,
      total_readings,
    }));
  }

  async getStationOccurrences(
    filters: ReportAlertFilters,
  ): Promise<ReportOccurrenceRow[]> {
    const fromTime = filters.from_date.getTime();
    const toTime = filters.to_date.getTime();
    const allowedStationIds =
      filters.property_id !== undefined
        ? new Set(
            this.stations
              .filter((s) => s.property_id === filters.property_id)
              .map((s) => s.id),
          )
        : null;

    return this.occurrences.filter((occ) => {
      const detectedMs = new Date(occ.detected_at).getTime();
      const resolvedMs = occ.resolved_at
        ? new Date(occ.resolved_at).getTime()
        : null;
      if (Number.isNaN(detectedMs) || detectedMs > toTime) {
        return false;
      }
      if (resolvedMs !== null && resolvedMs < fromTime) {
        return false;
      }
      if (
        filters.station_id !== undefined &&
        occ.station_id !== filters.station_id
      ) {
        return false;
      }
      if (
        allowedStationIds !== null &&
        !allowedStationIds.has(occ.station_id)
      ) {
        return false;
      }
      return true;
    });
  }

  async getStationAlertIntervals(
    filters: ReportAlertFilters,
  ): Promise<ReportAlertIntervalRow[]> {
    const fromTime = filters.from_date.getTime();
    const toTime = filters.to_date.getTime();
    const allowedStationIds =
      filters.property_id !== undefined
        ? new Set(
            this.stations
              .filter((s) => s.property_id === filters.property_id)
              .map((s) => s.id),
          )
        : null;

    return this.alertIntervals.filter((alert) => {
      const triggeredMs = new Date(alert.triggered_at).getTime();
      const ackMs = alert.acknowledged_at
        ? new Date(alert.acknowledged_at).getTime()
        : null;
      if (Number.isNaN(triggeredMs) || triggeredMs > toTime) {
        return false;
      }
      if (ackMs !== null && ackMs < fromTime) {
        return false;
      }
      if (
        filters.station_id !== undefined &&
        alert.station_id !== filters.station_id
      ) {
        return false;
      }
      if (
        allowedStationIds !== null &&
        !allowedStationIds.has(alert.station_id)
      ) {
        return false;
      }
      return true;
    });
  }
}
