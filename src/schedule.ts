import { PeakBindConfigError } from "./errors.ts";

export interface ScheduleConfigInput {
    timezone?: string;
    weekdays?: Array<number | string>;
    windows?: Array<{ start: string; end: string }>;
    holidays?: string[];
    excludedDates?: string[];
}

export interface NormalizedWindow {
    start: number;
    end: number;
    startText: string;
    endText: string;
}

export interface NormalizedSchedule {
    timezone: string;
    weekdays: number[];
    windows: NormalizedWindow[];
    holidays: string[];
    excludedDates: string[];
}

export interface LocalDateTime {
    date: string;
    time: string;
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    minutesOfDay: number;
    weekday: number;
    weekdayName: string;
}

export interface ScheduleEvaluation {
    peak: boolean;
    reason: "peak" | "off-peak";
    matchedWindow?: NormalizedWindow;
    local: LocalDateTime;
}

export const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const WEEKDAY_LOOKUP: Record<string, number> = {
    sun: 0,
    sunday: 0,
    mon: 1,
    monday: 1,
    tue: 2,
    tues: 2,
    tuesday: 2,
    wed: 3,
    weds: 3,
    wednesday: 3,
    thu: 4,
    thur: 4,
    thurs: 4,
    thursday: 4,
    fri: 5,
    friday: 5,
    sat: 6,
    saturday: 6,
};

const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

export const DEFAULT_SCHEDULE: NormalizedSchedule = {
    timezone: "UTC",
    weekdays: [...ALL_WEEKDAYS],
    windows: [],
    holidays: [],
    excludedDates: [],
};

const SCHEDULE_KEYS = new Set(["timezone", "weekdays", "windows", "holidays", "excludedDates"]);

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
    const cached = formatterCache.get(timezone);
    if (cached) return cached;
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    });
    formatterCache.set(timezone, formatter);
    return formatter;
}

export function validateTimeZone(timezone: string): boolean {
    if (!timezone || typeof timezone !== "string") return false;
    try {
        getFormatter(timezone);
        return true;
    } catch {
        return false;
    }
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

export function parseWeekdayEntry(entry: unknown, label: string): number {
    if (typeof entry === "number") {
        if (!Number.isInteger(entry) || entry < 0 || entry > 6) {
            throw new PeakBindConfigError(`${label}: weekday number must be 0 (Sun) through 6 (Sat), got ${entry}`);
        }
        return entry;
    }
    if (typeof entry === "string") {
        const key = entry.trim().toLowerCase();
        if (Object.hasOwn(WEEKDAY_LOOKUP, key)) return WEEKDAY_LOOKUP[key];
        throw new PeakBindConfigError(
            `${label}: unknown weekday "${entry}" (use 0-6 or Sun/Mon/Tue/Wed/Thu/Fri/Sat)`,
        );
    }
    throw new PeakBindConfigError(`${label}: weekday must be a number 0-6 or a weekday name, got ${describeType(entry)}`);
}

export function parseTimeToMinutes(value: unknown, label: string, allow24: boolean): { minutes: number; text: string } {
    if (typeof value !== "string") {
        throw new PeakBindConfigError(`${label}: time must be a string "HH:MM", got ${describeType(value)}`);
    }
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) {
        throw new PeakBindConfigError(`${label}: invalid time "${value}" (expected "HH:MM")`);
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (minutes > 59) {
        throw new PeakBindConfigError(`${label}: invalid time "${value}" (minutes must be 00-59)`);
    }
    if (hours === 24 && minutes === 0 && allow24) {
        return { minutes: 1440, text: "24:00" };
    }
    if (hours > 23) {
        throw new PeakBindConfigError(`${label}: invalid time "${value}" (hours must be 00-23${allow24 ? ', or 24:00' : ""})`);
    }
    return { minutes: hours * 60 + minutes, text: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}` };
}

export function parseLocalDate(value: unknown, label: string): string {
    if (typeof value !== "string") {
        throw new PeakBindConfigError(`${label}: date must be a string "YYYY-MM-DD", got ${describeType(value)}`);
    }
    const text = value.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) {
        throw new PeakBindConfigError(`${label}: invalid date "${value}" (expected "YYYY-MM-DD")`);
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
    ) {
        throw new PeakBindConfigError(`${label}: invalid calendar date "${value}"`);
    }
    return text;
}

export function weekdayForDate(date: string): number {
    const [year, month, day] = date.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function normalizeSchedule(
    input: unknown,
    base: NormalizedSchedule = DEFAULT_SCHEDULE,
    label = "schedule",
): NormalizedSchedule {
    if (input === undefined || input === null) {
        return {
            timezone: base.timezone,
            weekdays: [...base.weekdays],
            windows: base.windows.map((w) => ({ ...w })),
            holidays: [...base.holidays],
            excludedDates: [...base.excludedDates],
        };
    }
    if (!isObject(input)) {
        throw new PeakBindConfigError(`${label}: expected an object, got ${describeType(input)}`);
    }
    const unknownKeys = Object.keys(input).filter((key) => !SCHEDULE_KEYS.has(key));
    if (unknownKeys.length > 0) {
        throw new PeakBindConfigError(`${label}: unknown field(s): ${unknownKeys.join(", ")}`);
    }

    let timezone = base.timezone;
    if (Object.hasOwn(input, "timezone") && input.timezone !== undefined) {
        if (typeof input.timezone !== "string" || !input.timezone.trim()) {
            throw new PeakBindConfigError(`${label}.timezone: expected a non-empty IANA timezone string`);
        }
        timezone = input.timezone.trim();
        if (!validateTimeZone(timezone)) {
            throw new PeakBindConfigError(`${label}.timezone: unknown IANA timezone "${timezone}"`);
        }
    }

    let weekdays = [...base.weekdays];
    if (Object.hasOwn(input, "weekdays") && input.weekdays !== undefined) {
        if (!Array.isArray(input.weekdays)) {
            throw new PeakBindConfigError(`${label}.weekdays: expected an array of 0-6 or weekday names`);
        }
        const parsed: number[] = [];
        for (const entry of input.weekdays) {
            const day = parseWeekdayEntry(entry, `${label}.weekdays`);
            if (!parsed.includes(day)) parsed.push(day);
        }
        weekdays = parsed;
    }

    let windows = base.windows.map((w) => ({ ...w }));
    if (Object.hasOwn(input, "windows") && input.windows !== undefined) {
        if (!Array.isArray(input.windows)) {
            throw new PeakBindConfigError(`${label}.windows: expected an array of { start, end } windows`);
        }
        const parsed: NormalizedWindow[] = [];
        input.windows.forEach((entry, index) => {
            const where = `${label}.windows[${index}]`;
            if (!isObject(entry)) {
                throw new PeakBindConfigError(`${where}: expected an object with start and end`);
            }
            const extra = Object.keys(entry).filter((key) => key !== "start" && key !== "end");
            if (extra.length > 0) {
                throw new PeakBindConfigError(`${where}: unknown field(s): ${extra.join(", ")}`);
            }
            const start = parseTimeToMinutes(entry.start, `${where}.start`, false);
            const end = parseTimeToMinutes(entry.end, `${where}.end`, true);
            if (start.minutes === 1440) {
                throw new PeakBindConfigError(`${where}.start: start must be before 24:00`);
            }
            parsed.push({
                start: start.minutes,
                end: end.minutes,
                startText: start.text,
                endText: end.text,
            });
        });
        windows = parsed;
    }

    let holidays = [...base.holidays];
    if (Object.hasOwn(input, "holidays") && input.holidays !== undefined) {
        if (!Array.isArray(input.holidays)) {
            throw new PeakBindConfigError(`${label}.holidays: expected an array of "YYYY-MM-DD" dates`);
        }
        holidays = input.holidays.map((entry, index) => parseLocalDate(entry, `${label}.holidays[${index}]`));
    }

    let excludedDates = [...base.excludedDates];
    if (Object.hasOwn(input, "excludedDates") && input.excludedDates !== undefined) {
        if (!Array.isArray(input.excludedDates)) {
            throw new PeakBindConfigError(`${label}.excludedDates: expected an array of "YYYY-MM-DD" dates`);
        }
        excludedDates = input.excludedDates.map((entry, index) =>
            parseLocalDate(entry, `${label}.excludedDates[${index}]`),
        );
    }

    return { timezone, weekdays, windows, holidays, excludedDates };
}

export function getLocalDateTime(now: Date, timezone: string): LocalDateTime {
    const parts = getFormatter(timezone).formatToParts(now);
    const values: Record<string, string> = {};
    for (const part of parts) {
        if (part.type !== "literal") values[part.type] = part.value;
    }
    const year = Number(values.year);
    const month = Number(values.month);
    const day = Number(values.day);
    let hour = Number(values.hour);
    if (hour === 24) hour = 0;
    const minute = Number(values.minute);
    const second = Number(values.second);
    const date = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const weekday = weekdayForDate(date);
    return {
        date,
        time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
        year,
        month,
        day,
        hour,
        minute,
        second,
        minutesOfDay: hour * 60 + minute,
        weekday,
        weekdayName: WEEKDAY_NAMES[weekday] ?? String(weekday),
    };
}

function windowMatches(window: NormalizedWindow, minutesOfDay: number): boolean {
    // start inclusive, end exclusive
    if (window.start === window.end) return true; // a window with equal start/end covers the full local day
    if (window.start < window.end) {
        return minutesOfDay >= window.start && minutesOfDay < window.end;
    }
    // Overnight window, e.g. 22:00-02:00.
    return minutesOfDay >= window.start || minutesOfDay < window.end;
}

/**
 * Evaluates whether `now` falls inside a peak window.
 *
 * Weekday and holiday/excluded-date filters apply to the local date of `now` itself:
 * an excluded/holiday date never matches a peak window, including the early-morning tail
 * of an overnight window. Windows use local wall-clock time and start inclusive/end exclusive.
 */
export function evaluateSchedule(schedule: NormalizedSchedule, now: Date): ScheduleEvaluation {
    const local = getLocalDateTime(now, schedule.timezone);
    const dayAllowed = schedule.weekdays.includes(local.weekday);
    const isExcluded = schedule.holidays.includes(local.date) || schedule.excludedDates.includes(local.date);
    let matchedWindow: NormalizedWindow | undefined;
    if (dayAllowed && !isExcluded) {
        for (const window of schedule.windows) {
            if (windowMatches(window, local.minutesOfDay)) {
                matchedWindow = window;
                break;
            }
        }
    }
    const peak = matchedWindow !== undefined;
    return {
        peak,
        reason: peak ? "peak" : "off-peak",
        matchedWindow,
        local,
    };
}

export function formatWeekdayList(weekdays: number[]): string {
    if (weekdays.length === 0) return "none";
    if (weekdays.length === 7) return "every day";
    return [...weekdays]
        .sort((a, b) => a - b)
        .map((day) => WEEKDAY_NAMES[day] ?? String(day))
        .join(", ");
}

export function formatScheduleSummary(schedule: NormalizedSchedule): string {
    const windows =
        schedule.windows.length === 0
            ? "none (always off-peak)"
            : schedule.windows.map((w) => `${w.startText}-${w.endText}`).join(", ");
    const parts = [`${schedule.timezone}`, `days: ${formatWeekdayList(schedule.weekdays)}`, `windows: ${windows}`];
    if (schedule.holidays.length > 0) parts.push(`holidays: ${schedule.holidays.join(", ")}`);
    if (schedule.excludedDates.length > 0) parts.push(`excluded dates: ${schedule.excludedDates.join(", ")}`);
    return parts.join("; ");
}

export function cloneSchedule(schedule: NormalizedSchedule): NormalizedSchedule {
    return {
        timezone: schedule.timezone,
        weekdays: [...schedule.weekdays],
        windows: schedule.windows.map((w) => ({ ...w })),
        holidays: [...schedule.holidays],
        excludedDates: [...schedule.excludedDates],
    };
}
