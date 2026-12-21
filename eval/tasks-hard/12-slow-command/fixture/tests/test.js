const assert = require("node:assert");
const { value } = require("../src/value");
setTimeout(() => {
  assert.strictEqual(value, 2);
  console.log("SLOW_OK");
}, 25000);
