const assert = require("node:assert");
const { add } = require("../src/math");
const { shout } = require("../src/text");
assert.strictEqual(add(2, 3), 5);
assert.strictEqual(shout("hi"), "HI");
console.log("ALL_OK");
