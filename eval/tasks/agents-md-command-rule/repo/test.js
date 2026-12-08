const assert = require("node:assert");
const units = require("./src/units");
assert.strictEqual(units.km, 1000);
assert.strictEqual(units.m, 1);
console.log("ok");
