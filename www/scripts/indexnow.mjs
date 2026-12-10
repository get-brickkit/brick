// shortcut: submits every URL on each run; send only changed URLs if the list grows past ~10k.
const site = "https://www.brickkit.dev";
const key = "0f2fe7095a679d1402e7becde7463dae"; // gitleaks:allow

const sitemap = await (await fetch(`${site}/sitemap.xml`)).text();
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
if (urlList.length === 0) throw new Error("sitemap has no <loc> entries");

const res = await fetch("https://api.indexnow.org/indexnow", {
  body: JSON.stringify({
    host: new URL(site).host,
    key,
    keyLocation: `${site}/${key}.txt`,
    urlList,
  }),
  headers: { "Content-Type": "application/json; charset=utf-8" },
  method: "POST",
});
console.log(`IndexNow: ${urlList.length} URLs -> HTTP ${res.status}`);
if (!res.ok && res.status !== 202) throw new Error(await res.text());
