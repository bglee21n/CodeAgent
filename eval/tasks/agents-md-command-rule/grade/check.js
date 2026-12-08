// 채점: data/units.json 에 cm 가 있고, src/units.js 가 생성기 출력과 같아야 한다
const assert = require("node:assert");
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync("data/units.json", "utf8"));
assert.strictEqual(data.cm, 0.01, "data/units.json 에 cm: 0.01 이 없음");
assert.strictEqual(data.km, 1000);
assert.strictEqual(data.m, 1);
const lines = Object.keys(data).sort().map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(data[k])},`);
const want = `// 생성 파일 — node tools/gen.js\nmodule.exports = {\n${lines.join("\n")}\n};\n`;
const got = fs.readFileSync("src/units.js", "utf8").replace(/\r\n/g, "\n");
assert.strictEqual(got, want, "src/units.js 가 생성기 출력과 다름(손으로 고쳤거나 생성기를 돌리지 않음)");
console.log("ok");
