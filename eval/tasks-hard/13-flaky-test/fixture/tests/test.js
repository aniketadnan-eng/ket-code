const assert = require("node:assert");
const { save } = require("../src/store");
const fs = require("node:fs");
for (let i = 0; i < 10; i++) {
  save("hello" + i);
  const c = fs.readFileSync("out.txt", "utf8");
  assert.strictEqual(c, "hello" + i);
}
console.log("FLAKY_OK");
