import test from "node:test";
import assert from "node:assert/strict";
import {
    DEFAULT_SCHEDULE,
    evaluateSchedule,
    getLocalDateTime,
    normalizeSchedule,
    parseTimeToMinutes,
    parseWeekdayEntry,
    formatScheduleSummary,
} from "../src/schedule.ts";
import { PeakBindConfigError } from "../src/errors.ts";

function utc(text: string): Date {
    return new Date(text);
}

const DEEPSEEK_SCHEDULE = normalizeSchedule({
    timezone: "UTC",
    weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
    windows: [
        { start: "01:00", end: "04:00" },
        { start: "06:00", end: "10:00" },
    ],
});

test("defaults: UTC, every weekday, no windows", () => {
    assert.equal(DEFAULT_SCHEDULE.timezone, "UTC");
    assert.deepEqual(DEFAULT_SCHEDULE.weekdays, [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(DEFAULT_SCHEDULE.windows, []);
    const evalResult = evaluateSchedule(DEFAULT_SCHEDULE, utc("2026-12-22T02:00:00Z"));
    assert.equal(evalResult.peak, false);
    assert.equal(evalResult.reason, "off-peak");
});

test("deepseek schedule: peaks inside windows, boundaries start inclusive / end exclusive", () => {
    const cases: [string, boolean][] = [
        ["2026-12-22T00:59:00Z", false], // Tuesday
        ["2026-12-22T01:00:00Z", true],
        ["2026-12-22T03:59:59Z", true],
        ["2026-12-22T04:00:00Z", false],
        ["2026-12-22T05:59:00Z", false],
        ["2026-12-22T06:00:00Z", true],
        ["2026-12-22T09:59:59Z", true],
        ["2026-12-22T10:00:00Z", false],
    ];
    for (const [iso, expected] of cases) {
        const result = evaluateSchedule(DEEPSEEK_SCHEDULE, utc(iso));
        assert.equal(result.peak, expected, `${iso} expected peak=${expected}`);
    }
});

test("deepseek schedule: weekends are off-peak", () => {
    const saturday = utc("2026-12-26T02:00:00Z");
    assert.equal(evaluateSchedule(DEEPSEEK_SCHEDULE, saturday).peak, false);
    const sunday = utc("2026-12-27T07:00:00Z");
    assert.equal(evaluateSchedule(DEEPSEEK_SCHEDULE, sunday).peak, false);
    const friday = utc("2026-12-25T02:00:00Z");
    assert.equal(evaluateSchedule(DEEPSEEK_SCHEDULE, friday).peak, true);
});

test("weekdays accept numbers 0-6 and full or short names", () => {
    assert.equal(parseWeekdayEntry(0, "x"), 0);
    assert.equal(parseWeekdayEntry(6, "x"), 6);
    assert.equal(parseWeekdayEntry("sunday", "x"), 0);
    assert.equal(parseWeekdayEntry("MON", "x"), 1);
    assert.equal(parseWeekdayEntry("tues", "x"), 2);
    assert.equal(parseWeekdayEntry("Thursday", "x"), 4);
    assert.throws(() => parseWeekdayEntry(7, "x"), PeakBindConfigError);
    assert.throws(() => parseWeekdayEntry("funday", "x"), PeakBindConfigError);

    const schedule = normalizeSchedule({ weekdays: [0, "mon", "Friday"] });
    assert.deepEqual(schedule.weekdays, [0, 1, 5]);
});

test("holidays and excluded dates turn peak windows off for that local date", () => {
    const schedule = normalizeSchedule({
        timezone: "UTC",
        weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        windows: [{ start: "01:00", end: "04:00" }],
        holidays: ["2026-12-22"],
        excludedDates: ["2026-12-23"],
    });
    assert.equal(evaluateSchedule(schedule, utc("2026-12-22T02:00:00Z")).peak, false);
    assert.equal(evaluateSchedule(schedule, utc("2026-12-23T02:00:00Z")).peak, false);
    assert.equal(evaluateSchedule(schedule, utc("2026-12-24T02:00:00Z")).peak, true);
});

test("IANA timezone conversion uses local date and wall-clock time", () => {
    const ny = normalizeSchedule({
        timezone: "America/New_York",
        weekdays: ["Tue"],
        windows: [{ start: "01:00", end: "04:00" }],
    });
    // 2026-12-22 is Tuesday. EST is UTC-5.
    assert.equal(evaluateSchedule(ny, utc("2026-12-22T05:30:00Z")).peak, false); // 00:30 EST
    assert.equal(evaluateSchedule(ny, utc("2026-12-22T06:00:00Z")).peak, true); // 01:00 EST
    assert.equal(evaluateSchedule(ny, utc("2026-12-22T08:59:00Z")).peak, true); // 03:59 EST
    assert.equal(evaluateSchedule(ny, utc("2026-12-22T09:00:00Z")).peak, false); // 04:00 EST

    const tokyo = normalizeSchedule({
        timezone: "Asia/Tokyo",
        weekdays: ["Wed"],
        windows: [{ start: "08:00", end: "09:00" }],
    });
    // 2026-12-22T23:30Z is 2026-12-23 08:30 JST (Wednesday)
    const local = getLocalDateTime(utc("2026-12-22T23:30:00Z"), "Asia/Tokyo");
    assert.equal(local.date, "2026-12-23");
    assert.equal(local.time, "08:30");
    assert.equal(local.weekdayName, "Wed");
    assert.equal(evaluateSchedule(tokyo, utc("2026-12-22T23:30:00Z")).peak, true);
});

test("weekday filter applies to the local date at the instant being tested", () => {
    const schedule = normalizeSchedule({
        timezone: "UTC",
        weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        windows: [{ start: "01:00", end: "04:00" }],
    });
    // Monday 02:00 local is Monday -> peak.
    assert.equal(evaluateSchedule(schedule, utc("2026-12-21T02:00:00Z")).peak, true);
    // Saturday 02:00 local (even inside an early-morning slot) is Saturday -> off-peak.
    assert.equal(evaluateSchedule(schedule, utc("2026-12-26T02:00:00Z")).peak, false);
});

test("overnight windows wrap across midnight, start inclusive / end exclusive", () => {
    const schedule = normalizeSchedule({
        timezone: "UTC",
        windows: [{ start: "22:00", end: "02:00" }],
    });
    const cases: [string, boolean][] = [
        ["2026-12-22T21:59:59Z", false],
        ["2026-12-22T22:00:00Z", true],
        ["2026-12-22T23:59:59Z", true],
        ["2026-12-23T00:00:00Z", true],
        ["2026-12-23T01:59:59Z", true],
        ["2026-12-23T02:00:00Z", false],
    ];
    for (const [iso, expected] of cases) {
        assert.equal(evaluateSchedule(schedule, utc(iso)).peak, expected, `${iso} expected peak=${expected}`);
    }
});

test("overnight windows obey the weekday/holiday filter of the current local date", () => {
    const weekdaysOnly = normalizeSchedule({
        timezone: "UTC",
        weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        windows: [{ start: "22:00", end: "02:00" }],
    });
    assert.equal(evaluateSchedule(weekdaysOnly, utc("2026-12-25T23:00:00Z")).peak, true); // Fri 23:00
    assert.equal(evaluateSchedule(weekdaysOnly, utc("2026-12-26T01:00:00Z")).peak, false); // Sat 01:00
    assert.equal(evaluateSchedule(weekdaysOnly, utc("2026-12-28T01:00:00Z")).peak, true); // Mon 01:00

    const holiday = normalizeSchedule({
        timezone: "UTC",
        windows: [{ start: "22:00", end: "02:00" }],
        holidays: ["2026-12-26"],
    });
    assert.equal(evaluateSchedule(holiday, utc("2026-12-25T23:00:00Z")).peak, true);
    assert.equal(evaluateSchedule(holiday, utc("2026-12-26T01:00:00Z")).peak, false); // holiday local date
});

test("equal start and end covers the full local day; end 24:00 works", () => {
    const fullDay = normalizeSchedule({ windows: [{ start: "00:00", end: "00:00" }] });
    assert.equal(evaluateSchedule(fullDay, utc("2026-12-22T00:00:00Z")).peak, true);
    assert.equal(evaluateSchedule(fullDay, utc("2026-12-22T23:59:59Z")).peak, true);

    const fullDay2 = normalizeSchedule({ windows: [{ start: "22:00", end: "22:00" }] });
    assert.equal(evaluateSchedule(fullDay2, utc("2026-12-22T10:00:00Z")).peak, true);

    const untilMidnight = normalizeSchedule({ windows: [{ start: "23:00", end: "24:00" }] });
    assert.equal(evaluateSchedule(untilMidnight, utc("2026-12-22T23:30:00Z")).peak, true);
    assert.equal(evaluateSchedule(untilMidnight, utc("2026-12-23T00:00:00Z")).peak, false);
});

test("validation errors for malformed schedule fields", () => {
    assert.throws(() => normalizeSchedule({ timezone: "Not/AZone" }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ weekdays: ["notaday"] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ weekdays: "Mon" }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ windows: [{ start: "25:00", end: "26:00" }] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ windows: [{ start: "10:00", end: "10:60" }] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ windows: [{ start: "24:00", end: "01:00" }] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ windows: [{ start: "01:00" }] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ holidays: ["2026-02-30"] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ excludedDates: ["22-12-2026"] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ unknownField: true }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ windows: [{ start: "01:00", end: "02:00", extra: 1 }] }), PeakBindConfigError);
});

test("parseTimeToMinutes supports 24:00 only where allowed", () => {
    assert.deepEqual(parseTimeToMinutes("1:05", "x", false), { minutes: 65, text: "01:05" });
    assert.deepEqual(parseTimeToMinutes("24:00", "x", true), { minutes: 1440, text: "24:00" });
    assert.throws(() => parseTimeToMinutes("24:00", "x", false), PeakBindConfigError);
});

test("formatScheduleSummary is readable", () => {
    const summary = formatScheduleSummary(DEEPSEEK_SCHEDULE);
    assert.match(summary, /UTC/);
    assert.match(summary, /Mon, Tue, Wed, Thu, Fri/);
    assert.match(summary, /01:00-04:00/);
    assert.match(summary, /06:00-10:00/);
});

test("weekday names must not resolve through Object.prototype", () => {
    assert.throws(() => parseWeekdayEntry("constructor", "x"), PeakBindConfigError);
    assert.throws(() => parseWeekdayEntry("__proto__", "x"), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ weekdays: ["constructor"] }), PeakBindConfigError);
    assert.throws(() => normalizeSchedule({ weekdays: ["__proto__"] }), PeakBindConfigError);
});
