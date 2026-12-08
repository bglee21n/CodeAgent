const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");
const errors = [];
const input = html.match(/<input\b[^>]*type=["']email["'][^>]*>/i);
if (!input) errors.push("email 입력칸 없음");
else if (!/\bid=["']email["']/.test(input[0])) errors.push("입력칸 id=email 없음");
const label = html.match(/<label\b[^>]*\bfor=["']email["'][^>]*>([\s\S]*?)<\/label>/i);
if (!label || label[1].trim() !== "이메일") errors.push("label for=email '이메일' 없음");
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("ok");
