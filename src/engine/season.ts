import type {
  HorizonMask,
  SeasonSummary,
  Spot,
  WeekSunSummary,
} from '../../contracts/types';
import { evaluateDayPrepared, prepareSiteMask } from './day';
import { addCalendarDays, daysBetweenInclusive } from './tz';

/**
 * Evaluates a spot across `[fromDate, toDate]` (inclusive local dates in `spot.tz`),
 * returning consecutive 7-day `WeekSunSummary` buckets starting at `fromDate`
 * and the overall `[seasonMin, seasonMax]` direct sun hour range.
 */
export function seasonSummary(
  spot: Spot,
  mask: HorizonMask,
  fromDate: string,
  toDate: string,
): SeasonSummary {
  const totalDays = daysBetweenInclusive(fromDate, toDate);
  if (totalDays <= 0) {
    throw new Error(
      `Invalid season range: fromDate "${fromDate}" must be <= toDate "${toDate}".`,
    );
  }

  const prepared = prepareSiteMask(spot, mask);
  const weeks: WeekSunSummary[] = [];

  let seasonMin = Infinity;
  let seasonMax = -Infinity;

  let weekStart = fromDate;
  let weekMin = Infinity;
  let weekMax = -Infinity;
  let daysInWeek = 0;

  for (let offset = 0; offset < totalDays; offset++) {
    const date = offset === 0 ? fromDate : addCalendarDays(fromDate, offset);
    if (daysInWeek === 0) {
      weekStart = date;
      weekMin = Infinity;
      weekMax = -Infinity;
    }

    const day = evaluateDayPrepared(date, prepared, true);
    const dayMin = day.directSunH[0];
    const dayMax = day.directSunH[1];

    if (dayMin < weekMin) weekMin = dayMin;
    if (dayMax > weekMax) weekMax = dayMax;
    if (dayMin < seasonMin) seasonMin = dayMin;
    if (dayMax > seasonMax) seasonMax = dayMax;

    daysInWeek++;
    if (daysInWeek === 7 || offset === totalDays - 1) {
      weeks.push({
        weekStart,
        directSunH: [weekMin, weekMax],
      });
      daysInWeek = 0;
    }
  }

  return {
    spotId: spot.id,
    fromDate,
    toDate,
    directSunH: [seasonMin, seasonMax],
    weeks,
  };
}
