const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");
const errors = [];
if (!/<html[^>]*\blang\s*=\s*["']ko(-KR)?["']/i.test(html)) errors.push("html lang=ko 없음");
const title = html.match(/<title>([\s\S]*?)<\/title>/i);
if (!title || title[1].trim() !== "회원 가입") errors.push("title 이 '회원 가입' 이 아님");
if (!/<head>[\s\S]*<title>[\s\S]*<\/head>/i.test(html)) errors.push("title 이 head 안에 없음");
if (!/<h1>회원 가입<\/h1>/.test(html)) errors.push("본문이 바뀜");
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("ok");
