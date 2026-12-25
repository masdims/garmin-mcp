import { z } from "zod";
import { addDays } from "../../garmin/dates";
import { type ToolContext, READ_ONLY, dateRange, fetchInWindows, resolveRange } from "../context";
import { error, jsonResult, safely } from "../result";

type Row = Record<string, unknown>;

const asRow = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

function at(row: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((value, key) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    return (value as Row)[key];
  }, row);
}

function numberOrNull(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function dateKey(row: Row): string {
  const value = row.calendarDate ?? row.date ?? row.startTimestampLocal ?? row.startTimeLocal ??
    row.startTimestampGMT ?? row.startTimeGMT;
  if (typeof value !== "string") return "";
  return value.slice(0, 10);
}

function latestFirst(rows: Row[]): Row[] {
  return rows.filter((row) => dateKey(row)).slice().sort((a, b) => dateKey(b).localeCompare(dateKey(a)));
}

function stressValue(row: Row): number | null {
  return numberOrNull(
    row.avgStress,
    row.averageStressLevel,
    row.avgStressLevel,
    row.averageStress,
    row.stressLevel,
    at(row, "stress", "avgLevel"),
    at(row, "stress", "averageStressLevel"),
    at(row, "values", "overallStressLevel"),
  );
}

function heartRateValue(row: Row): number | null {
  return numberOrNull(
    row.restingHeartRate,
    row.restingHeartRateValue,
    row.restingHr,
    at(row, "heartRate", "restingValue"),
    at(row, "heartRate", "restingHeartRate"),
    at(row, "values", "restingHeartRate"),
    at(row, "values", "restingHeartRateValue"),
  );
}

function heartRateAverageValue(row: Row): number | null {
  return numberOrNull(
    row.lastSevenDaysAvgRestingHeartRate,
    row.lastSevenDaysAverageRestingHeartRate,
    at(row, "values", "lastSevenDaysAvgRestingHeartRate"),
  );
}

function spo2Values(row: Row): { average: number | null; lowest: number | null; latest: number | null } {
  return {
    average: numberOrNull(row.averageSpO2, row.averageSpo2, row.avgSpO2, at(row, "pulseOx", "avgValue")),
    lowest: numberOrNull(row.lowestSpO2, row.minSpO2, at(row, "pulseOx", "minValue")),
    latest: numberOrNull(row.latestSpO2, row.latestSpO2Value),
  };
}

function respirationValue(row: Row): number | null {
  return numberOrNull(
    row.avgWakingRespirationValue,
    row.averageRespirationValue,
    row.avgRespiration,
    at(row, "respiration", "avgValue"),
  );
}

function bodyBatteryValues(row: Row): { min: number | null; max: number | null } {
  const directMin = numberOrNull(
    row.bodyBatteryMin,
    row.bodyBatteryLowestValue,
    row.minValue,
    at(row, "bodyBattery", "minValue"),
    at(row, "values", "bodyBatteryLowestValue"),
    at(row, "values", "lowestValue"),
    at(row, "values", "minValue"),
  );
  const directMax = numberOrNull(
    row.bodyBatteryMax,
    row.bodyBatteryHighestValue,
    row.maxValue,
    at(row, "bodyBattery", "maxValue"),
    at(row, "values", "bodyBatteryHighestValue"),
    at(row, "values", "highestValue"),
    at(row, "values", "maxValue"),
  );
  // Garmin's report carries samples as [epochMs, level]. Derive extrema from
  // observed levels, never from charged/drained energy totals.
  const pairs = Array.isArray(row.bodyBatteryValuesArray) ? row.bodyBatteryValuesArray : [];
  const levels = pairs
    .filter((pair): pair is unknown[] => Array.isArray(pair) && pair.length >= 2)
    .map((pair) => numberOrNull(pair[1]))
    .filter((value): value is number => value !== null);
  return {
    min: directMin ?? (levels.length ? Math.min(...levels) : null),
    max: directMax ?? (levels.length ? Math.max(...levels) : null),
  };
}

function sourceSummary(rows: Row[], hasMetricValue: (row: Row) => boolean, errorMessage?: string) {
  const dates = rows.map(dateKey).filter(Boolean).sort();
  const valueRecords = rows.filter(hasMetricValue).length;
  return {
    status: errorMessage ? (valueRecords ? "partial" : "error") : valueRecords ? "available" : rows.length ? "no_values" : "empty",
    records: rows.length,
    valueRecords,
    latestDate: dates.at(-1) ?? null,
    ...(errorMessage ? { error: errorMessage.slice(0, 240) } : {}),
  };
}

/**
 * One normalized recovery response. Each metric is joined by its own calendar
 * date because Garmin can update sleep, HRV, stress, RHR and Body Battery at
 * different times. Source errors remain visible instead of becoming dashes.
 */
export function registerRecoveryTools({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_get_recovery_snapshot",
    {
      title: "Get complete recovery snapshot",
      description:
        "Return normalized daily resting heart rate, average stress and Body Battery max/min for a date range. Uses full Garmin daily-summary records plus dedicated stress, heart-rate and Body Battery endpoints as fallbacks. Each metric keeps its own latest date; source errors and empty ranges are reported explicitly.",
      inputSchema: z.object({
        ...dateRange,
        days: z.number().int().min(1).max(28).optional().describe("Convenience range length used only when startDate is omitted. Defaults to 28 days."),
      }),
      annotations: { title: "Get complete recovery snapshot", ...READ_ONLY },
    },
    ({ startDate, endDate, days }) =>
      safely(async () => {
        const end = endDate ?? today;
        const start = startDate ?? addDays(end, -((days ?? 28) - 1));
        const range = resolveRange(today, { startDate: start, endDate: end }, { maxDays: 28 });
        if ("error" in range) return error(range.error);

        const [dailyResult, heartRateStatsResult, stressResult, batteryStatsResult, batteryResult] = await Promise.allSettled([
          fetchInWindows<Row>(range.start, range.end, 28, async (from, to) => {
            const response = await garmin.getJson<{ data?: Row[] }>("/usersummary-service/v2/dailysummaries", {
              startDate: from,
              endDate: to,
            });
            return response?.data ?? [];
          }),
          fetchInWindows<Row>(range.start, range.end, 28, async (from, to) => {
            const response = await garmin.getJson<unknown>("/usersummary-service/stats/heartRate/daily/" + from + "/" + to);
            return Array.isArray(response) ? response.map(asRow) : [];
          }),
          fetchInWindows<Row>(range.start, range.end, 28, async (from, to) => {
            const response = await garmin.getJson<unknown>("/usersummary-service/stats/stress/daily/" + from + "/" + to);
            return Array.isArray(response) ? response.map(asRow) : [];
          }),
          fetchInWindows<Row>(range.start, range.end, 28, async (from, to) => {
            const response = await garmin.getJson<unknown>("/usersummary-service/stats/bodybattery/daily/" + from + "/" + to);
            return Array.isArray(response) ? response.map(asRow) : [];
          }),
          fetchInWindows<Row>(range.start, range.end, 28, async (from, to) => {
            const response = await garmin.getJson<unknown>("/wellness-service/wellness/bodyBattery/reports/daily", {
              startDate: from,
              endDate: to,
            });
            return Array.isArray(response) ? response.map(asRow) : [];
          }),
        ]);

        const dailyRows = dailyResult.status === "fulfilled" ? dailyResult.value : [];
        const heartRateStatsRows = heartRateStatsResult.status === "fulfilled" ? heartRateStatsResult.value : [];
        const stressRows = stressResult.status === "fulfilled" ? stressResult.value : [];
        const batteryStatsRows = batteryStatsResult.status === "fulfilled" ? batteryStatsResult.value : [];
        const batteryRows = batteryResult.status === "fulfilled" ? batteryResult.value : [];

        const dailyError = dailyResult.status === "rejected"
          ? (dailyResult.reason instanceof Error ? dailyResult.reason.message : String(dailyResult.reason))
          : undefined;
        const heartRateStatsError = heartRateStatsResult.status === "rejected"
          ? (heartRateStatsResult.reason instanceof Error ? heartRateStatsResult.reason.message : String(heartRateStatsResult.reason))
          : undefined;
        const stressError = stressResult.status === "rejected"
          ? (stressResult.reason instanceof Error ? stressResult.reason.message : String(stressResult.reason))
          : undefined;
        const batteryStatsError = batteryStatsResult.status === "rejected"
          ? (batteryStatsResult.reason instanceof Error ? batteryStatsResult.reason.message : String(batteryStatsResult.reason))
          : undefined;
        const batteryError = batteryResult.status === "rejected"
          ? (batteryResult.reason instanceof Error ? batteryResult.reason.message : String(batteryResult.reason))
          : undefined;

        const byDate = new Map<string, Row>();
        for (const row of [...dailyRows, ...heartRateStatsRows, ...stressRows, ...batteryStatsRows, ...batteryRows]) {
          const date = dateKey(row);
          if (!date || date < range.start || date > range.end) continue;
          const previous = byDate.get(date) ?? { calendarDate: date };
          const battery = bodyBatteryValues(row);
          const spo2 = spo2Values(row);
          byDate.set(date, {
            ...previous,
            calendarDate: date,
            restingHeartRate: heartRateValue(row) ?? previous.restingHeartRate ?? null,
            averageStress: stressValue(row) ?? previous.averageStress ?? null,
            bodyBatteryMin: battery.min ?? previous.bodyBatteryMin ?? null,
            bodyBatteryMax: battery.max ?? previous.bodyBatteryMax ?? null,
            averageSpO2: spo2.average ?? previous.averageSpO2 ?? null,
            lowestSpO2: spo2.lowest ?? previous.lowestSpO2 ?? null,
            latestSpO2: spo2.latest ?? previous.latestSpO2 ?? null,
            averageRespiration: respirationValue(row) ?? previous.averageRespiration ?? null,
          });
        }

        // Pulse Ox has a documented single-day endpoint. Only request dates
        // where the range summaries omitted the average or lowest SpO2.
        const recentSpO2Dates = Array.from({ length: 7 }, (_, index) => addDays(range.end, -index))
          .filter((date) => date >= range.start);
        const missingSpO2Dates = recentSpO2Dates.filter((date) => {
          const existing = byDate.get(date) ?? {};
          const current = spo2Values(existing);
          return current.average === null || current.lowest === null;
        });
        const spo2FallbackResults = await Promise.allSettled(
          missingSpO2Dates.map(async (date) => ({
            ...(asRow(await garmin.getJson<unknown>("/wellness-service/wellness/daily/spo2acclimation/" + date))),
            calendarDate: date,
          })),
        );
        const spo2FallbackRows = spo2FallbackResults.flatMap((result) =>
          result.status === "fulfilled" && (
            spo2Values(result.value).average !== null ||
            spo2Values(result.value).lowest !== null ||
            spo2Values(result.value).latest !== null
          ) ? [result.value] : [],
        );
        const spo2FallbackErrors = spo2FallbackResults
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason));
        const spo2FallbackError = spo2FallbackErrors.length
          ? spo2FallbackErrors.join(" | ")
          : undefined;
        const spo2FallbackSource = missingSpO2Dates.length
          ? sourceSummary(
              spo2FallbackRows,
              (row) => spo2Values(row).average !== null || spo2Values(row).lowest !== null || spo2Values(row).latest !== null,
              spo2FallbackError,
            )
          : { status: "not_needed", records: 0, valueRecords: 0, latestDate: null };
        for (const row of spo2FallbackRows) {
          const date = dateKey(row);
          const previous = byDate.get(date) ?? { calendarDate: date };
          const spo2 = spo2Values(row);
          byDate.set(date, {
            ...previous,
            averageSpO2: spo2.average ?? previous.averageSpO2 ?? null,
            lowestSpO2: spo2.lowest ?? previous.lowestSpO2 ?? null,
            latestSpO2: spo2.latest ?? previous.latestSpO2 ?? null,
          });
        }

        // Use Garmin's dedicated daily heart-rate endpoint when summary rows
        // contain no resting-HR field. Check the latest available dates first.
        let heartRateRecord: Row | null = null;
        let heartRateAverageRecord: Row | null = null;
        let heartRateError: string | undefined;
        // Include calendar days even when the daily-summary endpoint omitted
        // a row; the dedicated HR endpoint may still have a fresh reading.
        const recentCalendarDates = Array.from({ length: 7 }, (_, index) => addDays(range.end, -index))
          .filter((date) => date >= range.start);
        const latestHeartRateStatsRow = latestFirst(heartRateStatsRows)[0] ?? null;
        const latestSeriesDate = latestHeartRateStatsRow ? dateKey(latestHeartRateStatsRow) : null;
        const needsSevenDayAverageFallback = latestHeartRateStatsRow
          ? heartRateAverageValue(latestHeartRateStatsRow) === null
          : true;
        const fallbackDates = new Set([
          ...(needsSevenDayAverageFallback ? [latestSeriesDate ?? recentCalendarDates[0]!] : []),
          ...recentCalendarDates.filter((date) => numberOrNull(byDate.get(date)?.restingHeartRate) === null),
        ]);
        const dates = [...fallbackDates].sort((a, b) => b.localeCompare(a)).slice(0, 7);
        const needsHeartRate = dates.length > 0;
        if (needsHeartRate) {
          for (const date of dates) {
            try {
              const response = await garmin.getJson<unknown>("/wellness-service/wellness/dailyHeartRate", { date });
              const record = asRow(response);
              const rhr = heartRateValue(record);
              const rhrAverage = heartRateAverageValue(record);
              if (rhrAverage !== null) {
                heartRateAverageRecord = { ...record, calendarDate: date };
                const previous = byDate.get(date) ?? { calendarDate: date };
                byDate.set(date, { ...previous, lastSevenDaysAvgRestingHeartRate: rhrAverage });
              }
              if (rhr !== null) {
                heartRateRecord = { ...record, calendarDate: date };
                const previous = byDate.get(date) ?? { calendarDate: date };
                byDate.set(date, { ...previous, restingHeartRate: rhr });
                break;
              }
            } catch (cause) {
              heartRateError = cause instanceof Error ? cause.message : String(cause);
            }
          }
        }

        const rows = [...byDate.values()].sort((a, b) => String(a.calendarDate).localeCompare(String(b.calendarDate)));
        const latestWith = (key: string) => rows.slice().reverse().find((row) => numberOrNull(row[key]) !== null) ?? null;
        const latestRhr = latestWith("restingHeartRate");
        const latestStress = latestWith("averageStress");
        const latestBatteryMax = latestWith("bodyBatteryMax");
        const latestBatteryMin = latestWith("bodyBatteryMin");
        const latestSpO2 = latestWith("averageSpO2");
        const latestLowestSpO2 = latestWith("lowestSpO2");
        const latestRespiration = latestWith("averageRespiration");
        const recentRhr = rows
          .filter((row) => String(row.calendarDate) >= addDays(range.end, -6))
          .map((row) => numberOrNull(row.restingHeartRate))
          .filter((value): value is number => value !== null);
        const directSevenDayAverage = heartRateAverageValue(heartRateAverageRecord ?? {}) ??
          heartRateAverageValue(latestHeartRateStatsRow ?? {});
        const sevenDayAverageDate = heartRateAverageRecord
          ? dateKey(heartRateAverageRecord)
          : latestHeartRateStatsRow ? dateKey(latestHeartRateStatsRow) : latestRhr ? dateKey(latestRhr) : null;
        const calculatedSevenDayAverage = recentRhr.length >= 3
          ? Math.round((recentRhr.reduce((sum, value) => sum + value, 0) / recentRhr.length) * 10) / 10
          : null;
        const dateValue = (row: Row | null, key: string) =>
          row ? { date: String(row.calendarDate), value: numberOrNull(row[key]) } : null;

        const fallbackRhrPresent = heartRateValue(heartRateRecord ?? {}) !== null;
        const fallbackAveragePresent = heartRateAverageValue(heartRateAverageRecord ?? {}) !== null;
        const fallbackValueCount = Number(fallbackRhrPresent) + Number(fallbackAveragePresent);
        const fallbackRecordDates = [...new Set([
          heartRateRecord ? dateKey(heartRateRecord) : null,
          heartRateAverageRecord ? dateKey(heartRateAverageRecord) : null,
        ].filter((date): date is string => Boolean(date)))];
        const sources = {
          dailySummaries: sourceSummary(dailyRows, (row) => heartRateValue(row) !== null || stressValue(row) !== null || bodyBatteryValues(row).max !== null || bodyBatteryValues(row).min !== null || spo2Values(row).average !== null || respirationValue(row) !== null, dailyError),
          heartRateStats: sourceSummary(heartRateStatsRows, (row) => heartRateValue(row) !== null, heartRateStatsError),
          stress: sourceSummary(stressRows, (row) => stressValue(row) !== null, stressError),
          bodyBatteryDailyStats: sourceSummary(batteryStatsRows, (row) => bodyBatteryValues(row).max !== null || bodyBatteryValues(row).min !== null, batteryStatsError),
          bodyBatteryReports: sourceSummary(batteryRows, (row) => bodyBatteryValues(row).max !== null || bodyBatteryValues(row).min !== null, batteryError),
          spo2Fallback: spo2FallbackSource,
          heartRateFallback: {
            requested: needsHeartRate,
            status: heartRateError ? (fallbackValueCount ? "partial" : "error") :
              fallbackValueCount === 2 ? "available" : fallbackValueCount === 1 ? "partial" : needsHeartRate ? "empty" : "not_needed",
            records: fallbackRecordDates.length,
            valueRecords: fallbackValueCount,
            restingHeartRateReturned: fallbackRhrPresent,
            sevenDayAverageReturned: fallbackAveragePresent,
            latestDate: [heartRateRecord ? dateKey(heartRateRecord) : null, heartRateAverageRecord ? dateKey(heartRateAverageRecord) : null].filter(Boolean).sort().at(-1) ?? null,
            ...(heartRateError ? { error: heartRateError.slice(0, 240) } : {}),
          },
        };

        const anySourceSucceeded = [dailyResult, heartRateStatsResult, stressResult, batteryStatsResult, batteryResult].some((result) => result.status === "fulfilled");
        if (!anySourceSucceeded && !heartRateRecord && !heartRateAverageRecord && !spo2FallbackRows.length) {
          return error("All recovery data sources failed. " + [dailyError, heartRateStatsError, stressError, batteryStatsError, batteryError, spo2FallbackError, heartRateError].filter(Boolean).join(" | "));
        }

        const latestAnyDate = rows.map((row) => String(row.calendarDate)).filter(Boolean).sort().at(-1) ?? null;
        const staleDays = latestAnyDate
          ? Math.max(0, Math.floor((Date.parse(range.end + "T00:00:00Z") - Date.parse(latestAnyDate + "T00:00:00Z")) / 86_400_000))
          : null;

        return jsonResult({
          range: { startDate: range.start, endDate: range.end },
          generatedAt: new Date().toISOString(),
          latest: {
            restingHeartRate: dateValue(latestRhr, "restingHeartRate"),
            restingHeartRate7DayAverage: directSevenDayAverage !== null
              ? { date: sevenDayAverageDate ?? String(latestRhr?.calendarDate ?? ""), value: directSevenDayAverage }
              : calculatedSevenDayAverage !== null
                ? { date: String(latestRhr?.calendarDate ?? ""), value: calculatedSevenDayAverage, sampleDays: recentRhr.length }
                : null,
            averageStress: dateValue(latestStress, "averageStress"),
            bodyBatteryMax: dateValue(latestBatteryMax, "bodyBatteryMax"),
            bodyBatteryMin: dateValue(latestBatteryMin, "bodyBatteryMin"),
            averageSpO2: dateValue(latestSpO2, "averageSpO2"),
            lowestSpO2: dateValue(latestLowestSpO2, "lowestSpO2"),
            averageRespiration: dateValue(latestRespiration, "averageRespiration"),
          },
          rows,
          dataFreshness: {
            latestAnyDate,
            staleDays,
            todayRecordPresent: rows.some((row) => row.calendarDate === today),
          },
          sources,
        });
      }),
  );
}
