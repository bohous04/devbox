import { expect, test } from "bun:test";
import { nextMonthlyRenewal, weeklyResetOrder, type OrderView } from "../../shared/accountOrder";

const NOW = Date.UTC(2026, 11, 8, 10, 0);
const DAY = 24 * 3600_000;
const v = (id: string, weeklyPct: number | null, weeklyResetsAt: number | null, usable = true): OrderView =>
  ({ id, weeklyPct, weeklyResetsAt, usable });
const order = (xs: OrderView[]) => weeklyResetOrder(xs, (x) => x, NOW, 90).map((x) => x.id);

test("accounts with weekly room come first, soonest weekly reset on top", () => {
  expect(order([v("late", 10, NOW + 6 * DAY), v("soon", 50, NOW + 2 * DAY), v("mid", 0, NOW + 4 * DAY)]))
    .toEqual(["soon", "mid", "late"]);
});

test("weekly-exhausted accounts go below, the one coming back first on top of them", () => {
  expect(order([v("fullLate", 95, NOW + 5 * DAY), v("free", 10, NOW + 6 * DAY), v("fullSoon", 100, NOW + DAY)]))
    .toEqual(["free", "fullSoon", "fullLate"]);
});

test("an exhausted window whose reset already passed has room again", () => {
  expect(order([v("free", 10, NOW + 6 * DAY), v("reset", 100, NOW - 1000)])).toEqual(["free", "reset"]);
  expect(order([v("reset", 100, NOW - 1000), v("full", 95, NOW + DAY)])).toEqual(["reset", "full"]);
});

test("unknown reset sorts after known ones within its group; unusable accounts last", () => {
  expect(order([v("off", 0, NOW + DAY, false), v("unknown", null, null), v("known", 30, NOW + 3 * DAY)]))
    .toEqual(["known", "unknown", "off"]);
});

test("ties are broken by id, so the order is stable", () => {
  expect(order([v("b", 10, NOW + DAY), v("a", 10, NOW + DAY)])).toEqual(["a", "b"]);
});

test("next monthly renewal: same day of month as the subscription start", () => {
  const created = Date.UTC(2026, 10, 19, 22, 30);
  expect(nextMonthlyRenewal(created, NOW)).toBe(Date.UTC(2026, 11, 19, 22, 30));
  expect(nextMonthlyRenewal(created, Date.UTC(2026, 11, 20))).toBe(Date.UTC(2027, 0, 19, 22, 30));
});

test("next monthly renewal clamps to the month's last day (31 Jan → 28 Feb)", () => {
  expect(nextMonthlyRenewal(Date.UTC(2026, 0, 31, 12), Date.UTC(2026, 1, 1))).toBe(Date.UTC(2026, 1, 28, 12));
  expect(nextMonthlyRenewal(Date.UTC(2026, 0, 31, 12), Date.UTC(2026, 2, 1))).toBe(Date.UTC(2026, 2, 31, 12));
});
