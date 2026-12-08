const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");
const hrefs = [...html.matchAll(/href=["']([^"']+)["']/g)].map((m) => m[1]);
const errors = [];
for (const h of hrefs) if (!fs.existsSync(h)) errors.push("없는 파일: " + h);
if (hrefs.length !== 3) errors.push("링크 수가 3이 아님: " + hrefs.length);
if (!hrefs.includes("about.html")) errors.push("about.html 링크 없음");
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("ok");
