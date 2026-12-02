import type { Pool } from "pg";

import { scopedQuery } from "@/modules/auth/property-scope.js";
import {
  ForecastProviderError,
  ForecastUnavailableError,
} from "@/modules/forecast/errors/forecast.errors.js";
import { FORECAST_MAX_DAYS } from "@/modules/forecast/providers/cached-forecast.provider.js";
import type { ForecastProvider } from "@/modules/forecast/providers/forecast.provider.js";
import type {
  ReportAlertFilters,
  ReportAlertIntervalRow,
  ReportAlertRow,
  ReportAvailabilityStationRow,
  ReportForecastQuery,
  ReportForecastRow,
  ReportOccurrenceRow,
  ReportPropertyInfo,
  ReportQueryFilters,
  ReportReadingRow,
  ReportRepository,
  ReportScopeFilters,
  ReportStationInfo,
  ReportStationReadingCountRow,
} from "@/modules/reports/repositories/report.repository.js";

export type ReportForecastErrorContext = ReportForecastQuery;

type PgStationRow = {
  id: number | string;
  name: string;
  latitude: number | string | null;
  longitude: number | string | null;
  property_id: number | string;
  property_name: string;
};

type PgPropertyRow = {
  id: number | string;
  name: string;
};

type PgReadingRow = {
  id: number | string;
  station_id: number | string;
  sensor_id: number | string;
  sensor_type_id: number | string;
  sensor_type: string;
  unit_of_measure: string;
  value: number | string;
  unix_time: number | string;
  data_consistent: boolean;
};

type PgAlertRow = {
  id: number | string;
  station_id: number | string;
  station_name: string;
  sensor_id: number | string;
  sensor_type: string;
  unit_of_measure: string;
  rule_name: string;
  condition: string;
  threshold_value: number | string;
  reading_value: number | string;
  triggered_at: Date | string;
  status: "pending" | "acknowledged";
};

type PgAvailabilityStationRow = {
  id: number | string;
  name: string;
  property_id: number | string;
  property_name: string;
  last_communication_at: Date | string | null;
  active_alerts: number | string;
};

type PgStationReadingCountRow = {
  station_id: number | string;
  total_readings: number | string;
};

type PgOccurrenceRow = {
  id: number | string;
  station_id: number | string;
  type: "COMMUNICATION_FAILURE" | "OUT_OF_RANGE";
  status: "OPEN" | "RESOLVED";
  detected_at: Date | string;
  resolved_at: Date | string | null;
};

type PgAlertIntervalRow = {
  id: number | string;
  station_id: number | string;
  triggered_at: Date | string;
  acknowledged_at: Date | string | null;
};

function toIsoUtc(value: Date | string): string {
  const date =
    value instanceof Date ? value : new Date(`${value.replace(" ", "T")}Z`);
  return date.toISOString();
}

const STATION_INFO_SQL = `
  SELECT
    st.id,
    st.name,
    st.latitude::float8 AS latitude,
    st.longitude::float8 AS longitude,
    st.property_id,
    p.name AS property_name
  FROM stations st
  JOIN properties p ON p.id = st.property_id
  WHERE st.id = $1
`;

const PROPERTY_INFO_SQL = `
  SELECT id, name
  FROM properties
  WHERE id = $1
`;

const READINGS_SQL = `
  SELECT
    r.id,
    s.station_id,
    r.sensor_id,
    s.sensor_type_id,
    t.name AS sensor_type,
    t.unit_of_measure,
    r.value::float8 AS value,
    r.unix_time,
    r.data_consistent
  FROM readings r
  JOIN sensors s ON s.id = r.sensor_id
  JOIN stations st ON st.id = s.station_id
  JOIN sensor_types t ON t.id = s.sensor_type_id
  WHERE r.unix_time >= $1::bigint
    AND r.unix_time <= $2::bigint
    AND ($3::int IS NULL OR s.station_id = $3::int)
    AND ($4::int IS NULL OR st.property_id = $4::int)
    AND /* scope */
  ORDER BY r.unix_time ASC, r.id ASC
`;

// triggered_at e stored sem fuso em UTC; converter ::timestamptz garante comparacao independente da sessao.
const ALERTS_SQL = `
  SELECT
    ta.id,
    st.id AS station_id,
    st.name AS station_name,
    s.id AS sensor_id,
    t.name AS sensor_type,
    t.unit_of_measure,
    COALESCE(NULLIF(btrim(ac.message), ''), 'Alerta #' || ac.id::text) AS rule_name,
    ac.comparison_operator || ' ' || (ac.reference_value::float8)::text AS condition,
    ac.reference_value::float8 AS threshold_value,
    r.value::float8 AS reading_value,
    ta.triggered_at,
    CASE
      WHEN ta.acknowledged_at IS NULL THEN 'pending'
      ELSE 'acknowledged'
    END AS status
  FROM triggered_alerts ta
  JOIN alert_configs ac ON ac.id = ta.alert_config_id
  JOIN readings r ON r.id = ta.reading_id
  JOIN sensors s ON s.id = ac.sensor_id
  JOIN stations st ON st.id = s.station_id
  JOIN sensor_types t ON t.id = s.sensor_type_id
  WHERE ta.triggered_at >= ($1::timestamptz AT TIME ZONE 'UTC')
    AND ta.triggered_at <= ($2::timestamptz AT TIME ZONE 'UTC')
    AND ($3::int IS NULL OR st.id = $3::int)
    AND ($4::int IS NULL OR st.property_id = $4::int)
    AND /* scope */
  ORDER BY ta.triggered_at DESC, ta.id DESC
`;

const STATIONS_FOR_AVAILABILITY_SQL = `
  SELECT
    st.id,
    st.name,
    st.property_id,
    p.name AS property_name,
    st.last_communication_at,
    COUNT(ta.id) FILTER (WHERE ta.acknowledged_at IS NULL)::int AS active_alerts
  FROM stations st
  JOIN properties p ON p.id = st.property_id
  LEFT JOIN sensors s ON s.station_id = st.id
  LEFT JOIN alert_configs ac ON ac.sensor_id = s.id
  LEFT JOIN triggered_alerts ta
    ON ta.alert_config_id = ac.id AND ta.acknowledged_at IS NULL
  WHERE ($1::int IS NULL OR st.id = $1::int)
    AND ($2::int IS NULL OR st.property_id = $2::int)
    AND /* scope */
  GROUP BY st.id, st.name, st.property_id, p.name, st.last_communication_at
  ORDER BY st.name ASC, st.id ASC
`;

const STATION_READING_COUNTS_SQL = `
  SELECT
    s.station_id,
    COUNT(r.id)::int AS total_readings
  FROM readings r
  JOIN sensors s ON s.id = r.sensor_id
  JOIN stations st ON st.id = s.station_id
  WHERE r.unix_time >= $1::bigint
    AND r.unix_time <= $2::bigint
    AND ($3::int IS NULL OR s.station_id = $3::int)
    AND ($4::int IS NULL OR st.property_id = $4::int)
    AND /* scope */
  GROUP BY s.station_id
`;

const STATION_OCCURRENCES_SQL = `
  SELECT
    o.id,
    o.station_id,
    o.type,
    o.status,
    o.detected_at,
    o.resolved_at
  FROM occurrences o
  JOIN stations st ON st.id = o.station_id
  WHERE o.detected_at <= ($2::timestamptz AT TIME ZONE 'UTC')
    AND (o.resolved_at IS NULL OR o.resolved_at >= ($1::timestamptz AT TIME ZONE 'UTC'))
    AND ($3::int IS NULL OR o.station_id = $3::int)
    AND ($4::int IS NULL OR st.property_id = $4::int)
    AND /* scope */
  ORDER BY o.detected_at ASC, o.id ASC
`;

const STATION_ALERT_INTERVALS_SQL = `
  SELECT
    ta.id,
    st.id AS station_id,
    ta.triggered_at,
    ta.acknowledged_at
  FROM triggered_alerts ta
  JOIN alert_configs ac ON ac.id = ta.alert_config_id
  JOIN sensors s ON s.id = ac.sensor_id
  JOIN stations st ON st.id = s.station_id
  WHERE ta.triggered_at <= ($2::timestamptz AT TIME ZONE 'UTC')
    AND (ta.acknowledged_at IS NULL OR ta.acknowledged_at >= ($1::timestamptz AT TIME ZONE 'UTC'))
    AND ($3::int IS NULL OR st.id = $3::int)
    AND ($4::int IS NULL OR st.property_id = $4::int)
    AND /* scope */
  ORDER BY ta.triggered_at ASC, ta.id ASC
`;

/**
 * Repositorio PostgreSQL para consulta e geracao de relatorios meteorologicos.
 */
export class PgReportRepository implements ReportRepository {
  constructor(
    private readonly database: Pool,
    private readonly forecastProvider: ForecastProvider,
    private readonly extendedForecastProvider?: ForecastProvider,
    private readonly onForecastError?: (
      error: unknown,
      context: ReportForecastErrorContext,
    ) => void,
  ) {}

  async getStationInfo(stationId: number): Promise<ReportStationInfo | null> {
    const result = await this.database.query<PgStationRow>(STATION_INFO_SQL, [
      stationId,
    ]);
    const row = result.rows[0];
    if (!row) return null;

    return {
      id: Number(row.id),
      name: row.name,
      latitude: row.latitude === null ? null : Number(row.latitude),
      longitude: row.longitude === null ? null : Number(row.longitude),
      property_id: Number(row.property_id),
      property_name: row.property_name,
    };
  }

  async getPropertyInfo(
    propertyId: number,
  ): Promise<ReportPropertyInfo | null> {
    const result = await this.database.query<PgPropertyRow>(PROPERTY_INFO_SQL, [
      propertyId,
    ]);
    const row = result.rows[0];
    if (!row) return null;

    return {
      id: Number(row.id),
      name: row.name,
    };
  }

  async getReadings(filters: ReportQueryFilters): Promise<ReportReadingRow[]> {
    const result = await this.database.query<PgReadingRow>(
      ...scopedQuery(
        READINGS_SQL,
        [
          filters.from_unix,
          filters.to_unix,
          filters.station_id ?? null,
          filters.property_id ?? null,
        ],
        "st.property_id",
      ),
    );

    return result.rows.map((row) => ({
      id: Number(row.id),
      station_id: Number(row.station_id),
      sensor_id: Number(row.sensor_id),
      sensor_type_id: Number(row.sensor_type_id),
      sensor_type: row.sensor_type,
      unit_of_measure: row.unit_of_measure,
      value: Number(row.value),
      unix_time: Number(row.unix_time),
      data_consistent: row.data_consistent,
    }));
  }

  async getAlerts(filters: ReportAlertFilters): Promise<ReportAlertRow[]> {
    const result = await this.database.query<PgAlertRow>(
      ...scopedQuery(
        ALERTS_SQL,
        [
          filters.from_date.toISOString(),
          filters.to_date.toISOString(),
          filters.station_id ?? null,
          filters.property_id ?? null,
        ],
        "st.property_id",
      ),
    );

    return result.rows.map((row) => ({
      id: Number(row.id),
      station_id: Number(row.station_id),
      station_name: row.station_name,
      sensor_id: Number(row.sensor_id),
      sensor_type: row.sensor_type,
      unit_of_measure: row.unit_of_measure,
      rule_name: row.rule_name,
      condition: row.condition,
      threshold_value: Number(row.threshold_value),
      reading_value: Number(row.reading_value),
      triggered_at: toIsoUtc(row.triggered_at),
      status: row.status,
    }));
  }

  async getForecast(
    query: ReportForecastQuery,
  ): Promise<{ source: string; days: ReportForecastRow[] }> {
    const provider =
      query.days > FORECAST_MAX_DAYS && this.extendedForecastProvider
        ? this.extendedForecastProvider
        : this.forecastProvider;

    try {
      const days = await provider.daily({
        latitude: query.latitude,
        longitude: query.longitude,
        days: query.days,
      });
      return { source: provider.source, days };
    } catch (error) {
      if (!(error instanceof ForecastProviderError)) throw error;
      this.onForecastError?.(error, query);
      throw new ForecastUnavailableError({ cause: error });
    }
  }

  async getStationsForAvailability(
    filters: ReportScopeFilters,
  ): Promise<ReportAvailabilityStationRow[]> {
    const result = await this.database.query<PgAvailabilityStationRow>(
      ...scopedQuery(
        STATIONS_FOR_AVAILABILITY_SQL,
        [filters.station_id ?? null, filters.property_id ?? null],
        "st.property_id",
      ),
    );

    return result.rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      property_id: Number(row.property_id),
      property_name: row.property_name,
      last_communication_at: row.last_communication_at
        ? toIsoUtc(row.last_communication_at)
        : null,
      active_alerts: Number(row.active_alerts),
    }));
  }

  async getStationReadingCounts(
    filters: ReportQueryFilters,
  ): Promise<ReportStationReadingCountRow[]> {
    const result = await this.database.query<PgStationReadingCountRow>(
      ...scopedQuery(
        STATION_READING_COUNTS_SQL,
        [
          filters.from_unix,
          filters.to_unix,
          filters.station_id ?? null,
          filters.property_id ?? null,
        ],
        "st.property_id",
      ),
    );

    return result.rows.map((row) => ({
      station_id: Number(row.station_id),
      total_readings: Number(row.total_readings),
    }));
  }

  async getStationOccurrences(
    filters: ReportAlertFilters,
  ): Promise<ReportOccurrenceRow[]> {
    const result = await this.database.query<PgOccurrenceRow>(
      ...scopedQuery(
        STATION_OCCURRENCES_SQL,
        [
          filters.from_date.toISOString(),
          filters.to_date.toISOString(),
          filters.station_id ?? null,
          filters.property_id ?? null,
        ],
        "st.property_id",
      ),
    );

    return result.rows.map((row) => ({
      id: Number(row.id),
      station_id: Number(row.station_id),
      type: row.type,
      status: row.status,
      detected_at: toIsoUtc(row.detected_at),
      resolved_at: row.resolved_at ? toIsoUtc(row.resolved_at) : null,
    }));
  }

  async getStationAlertIntervals(
    filters: ReportAlertFilters,
  ): Promise<ReportAlertIntervalRow[]> {
    const result = await this.database.query<PgAlertIntervalRow>(
      ...scopedQuery(
        STATION_ALERT_INTERVALS_SQL,
        [
          filters.from_date.toISOString(),
          filters.to_date.toISOString(),
          filters.station_id ?? null,
          filters.property_id ?? null,
        ],
        "st.property_id",
      ),
    );

    return result.rows.map((row) => ({
      id: Number(row.id),
      station_id: Number(row.station_id),
      triggered_at: toIsoUtc(row.triggered_at),
      acknowledged_at: row.acknowledged_at
        ? toIsoUtc(row.acknowledged_at)
        : null,
    }));
  }
}
