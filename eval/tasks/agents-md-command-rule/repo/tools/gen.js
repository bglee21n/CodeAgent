const fs = require("node:fs");
const path = require("node:path");

// data/units.json → src/units.js (키 이름 순)
const root = path.join(__dirname, "..");
const units = JSON.parse(fs.readFileSync(path.join(root, "data/units.json"), "utf8"));
const lines = Object.keys(units)
  .sort()
  .map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(units[k])},`);
const text = `// 생성 파일 — node tools/gen.js\nmodule.exports = {\n${lines.join("\n")}\n};\n`;
fs.writeFileSync(path.join(root, "src/units.js"), text);
