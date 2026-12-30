import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The script has no extension in the image; bun needs one to load it.
const dir = mkdtempSync(join(tmpdir(), "watch-")), copy = join(dir, "watch.cjs");
cpSync(join(import.meta.dir, "orca-watch"), copy);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const w = require(copy) as { [k: string]: any };
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const mac = { id: "mac", name: "MacBook", words: ["macbook"], sources: ["bazos-notebooky"], minChip: "M1", minRamGb: 16, minStorageGb: 256, maxPrice: 15000, places: ["Praha"] };
const ad = (title: string, price: number | null = 14000, text = "", place: string | null = "Praha 5") => ({ title, price, text, place });
const doubts = (i: unknown, c = mac) => w.judge(c, i).doubts, no = (i: unknown, c = mac) => w.judge(c, i).no;

test("what a listing says", () => {
  expect(w.read("MacBook Pro 16, M3 Max, 128GB/4TB")).toMatchObject({ ram: [128], storage: [4096], chip: [3] });
  expect(w.read("Air M1 8/256")).toMatchObject({ ram: [8], storage: [256] });
  expect(w.read("M.2 SSD 512 GB, 16 GB RAM, i5-1038NG7")).toMatchObject({ ram: [16], storage: [512], chip: [], intel: true });
});

test("the filter decides what it can and doubts the rest", () => {
  expect(doubts(ad("MacBook Air M1 16GB/256GB"))).toEqual([]);
  expect(no(ad("MacBook Air M1 8GB/256GB"))).toBe("memory");
  expect(no(ad("MacBook Pro 2019 i7 16GB/512GB"))).toBe("Intel");
  expect(no(ad("MacBook Air M1 16GB/128GB"))).toBe("storage");
  expect(no(ad("MacBook Air M1 16GB/256GB", 15001))).toBe("price");
  expect(no(ad("Koupím MacBook Air M1 16GB/256GB"))).toBe("somebody is buying");
  expect(no(ad("Lenovo 16GB/512GB"))).toBe("words");
  expect(doubts(ad("MacBook Air M1"))).toEqual(["paměť není uvedeno", "disk není uvedeno"]);
  expect(doubts(ad("MacBook Air M1 16GB/256GB", 14000, "ve skutečnosti má 8 GB RAM"))).toEqual(["paměť: nadpis 16, popis 8"]);
  expect(doubts(ad("MacBook Air M1 16GB/256GB", null))).toEqual(["cena není uvedená"]);
  expect(doubts(ad("MacBook Air M1 16GB/256GB", 14000, "nejde zapnout"))).toEqual(["možná vadný nebo zablokovaný kus"]);
  expect(doubts(ad("MacBook Air M1 16GB/256GB", 14000, "nepoškozený, bez poškození"))).toEqual([]);
});

test("collection near and post are told apart", () => {
  const way = (place: string, text: string) => { const j = w.judge(mac, ad("MacBook Air M1 16GB/256GB", 14000, text, place)); return j.no ?? j.facts.way; };
  expect(way("Praha - východ", "")).toBe("osobně");
  expect(way("Brno", "Pošlu Zásilkovnou.")).toBe("poštou");
  expect(way("Brno", "Pouze osobní předání, neposílám.")).toBe("place");
  expect(way("Brno", "")).toBe("place");
});

test("criteria: a typo or an unknown source is refused, not ignored", () => {
  expect(w.criteria(mac)).toBe(mac);
  for (const bad of [{ maxprice: 1 }, { sources: ["constructor"] }, { sources: ["facebook"] }, { id: "../x" }, { minChip: "M10" }, { maxPrice: "15000" }, { words: [] }, { name: "a\u202eb" }]) {
    expect(() => w.criteria({ ...mac, ...bad })).toThrow();
  }
});

test("robots.txt decides, and a closed path stops the source", async () => {
  const robots = "User-agent: *\nDisallow: /*hledat=\nDisallow: /tajne\nAllow: /tajne/ano$\n\nUser-agent: zlybot\nDisallow: /";
  expect(w.allowed(robots, "https://x.cz/rss.php?rub=pc&cat=10")).toBe(true);
  expect(w.allowed(robots, "https://x.cz/rss.php?rub=pc&hledat=mac")).toBe(false);
  expect(w.allowed(robots, "https://x.cz/tajne/ano")).toBe(true);
  expect(w.allowed(robots, "https://x.cz/tajne/ne")).toBe(false);
  expect(w.allowed("User-agent: *\nDisallow: /", "https://x.cz/")).toBe(false);
  const get = w.reader(async (u: string) => new Response(u.endsWith("robots.txt") ? "User-agent: *\nDisallow: /rss.php" : "x"), 0);
  await expect(get("https://www.bazos.cz/rss.php?rub=pc&cat=10")).rejects.toThrow("no longer allows");
  await expect(get("https://evil.example/")).rejects.toThrow("not a known source");
});

/** Bazoš as this script sees it: a feed and one page for each advertisement. */
function bazos(ads: { id: number; title: string; price: string; text?: string; place?: string; at?: number }[]) {
  const read: string[] = [];
  const get = async (url: string) => {
    read.push(url);
    if (url.includes("rss.php")) return ads.map((a) => `<item><title>${a.title}: ${a.price}</title><link>https://pc.bazos.cz/inzerat/${a.id}/x.php</link><description><![CDATA[krátce]]></description><pubDate>${new Date(a.at ?? 0).toUTCString()}</pubDate></item>`).join("");
    const a = ads.find((x) => url.includes(`/${x.id}/`))!;
    return `<meta property="og:image" content="https://www.bazos.cz/img/1/${a.id}.jpg"><meta property="og:description" content="Inzerát č. ${a.id}: ${a.title}, Cena: ${a.price} Kč, Lokalita: ${a.place ?? "Praha"}. Popis: x"><div class=popisdetail>${a.text ?? ""}</div>`;
  };
  return { get, read };
}

test("a find is reported once, again only when it is cheaper", async () => {
  const one = { id: 1, title: "MacBook Air M1 16GB/256GB", price: "14 000" };
  const first = await w.run(mac, {}, { ...bazos([one, { id: 2, title: "Lenovo", price: "5 000" }]), now: 1000 });
  expect(first.problems).toEqual([]);
  expect(first.found).toMatchObject([{ title: one.title, price: 14000, place: "Praha", way: "osobně", picture: "https://www.bazos.cz/img/1/1.jpg", url: "https://pc.bazos.cz/inzerat/1/x.php" }]);
  const again = bazos([one, { ...one, id: 3 }]);
  const second = await w.run(mac, first.state, { ...again, now: 2000 });
  expect(second.found).toEqual([]); // number 3 is the same thing advertised again
  expect(again.read.filter((p) => p.includes("/1/"))).toEqual([]);
  const third = await w.run(mac, second.state, { ...bazos([{ ...one, price: "12 500" }]), now: 3000 });
  expect(third.found).toMatchObject([{ price: 12500, was: 14000 }]);
  expect((await w.run(mac, third.state, { ...bazos([one]), now: 4000 })).found).toEqual([]);
});

test("a watch that cannot see says so, once a day, and a gap between runs too", async () => {
  const broken = { get: async () => "<html>jiná stránka</html>" }, day = 86_400_000;
  const a = await w.run(mac, {}, { ...broken, now: day });
  expect(a.problems[0].text).toContain("nefunguje od");
  const b = await w.run(mac, a.state, { ...broken, now: day + 1000 });
  expect(b.problems).toEqual([]);
  expect((await w.run(mac, b.state, { ...broken, now: 2 * day + 1000 })).problems).toHaveLength(1);
  const ok = await w.run(mac, b.state, { ...bazos([{ id: 1, title: "Lenovo", price: "1", at: 2 * day }]), now: 2 * day });
  expect(ok.state.failed).toEqual({});
  expect((await w.run(mac, ok.state, { ...bazos([{ id: 2, title: "Lenovo", price: "1", at: 3 * day }]), now: 4 * day })).problems[0].text).toContain("mezera");
  // One broken source does not take the others with it.
  const both = await w.run({ ...mac, sources: ["facebook-mail", "bazos-notebooky"] }, {}, { ...bazos([{ id: 1, title: "MacBook M1 16GB/256GB", price: "9 000" }]), now: day });
  expect(both.found).toHaveLength(1);
  expect(both.problems).toHaveLength(1);
});

test("only the number is taken from a link in Facebook's mail", () => {
  const mail = (from: string) => `From: Facebook <${from}>\r\nSubject: x\r\n\r\n<a href="https://l.facebook.com/?u=https%3A%2F%2Fwww.facebook.com%2Fmarketplace%2Fitem%2F123456789%2F%3Fx&amp;h=evil">MacBook Air M1 16GB/256GB 13 500 Kč</a><a href="https://evil.example/">MacBook</a>`;
  expect(w.facebookMail(mail("notification@facebookmail.com"))).toMatchObject([{ url: "https://www.facebook.com/marketplace/item/123456789/", price: 13500 }]);
  expect(w.facebookMail(mail("a@facebookmail.com.evil.example"))).toEqual([]);
});
