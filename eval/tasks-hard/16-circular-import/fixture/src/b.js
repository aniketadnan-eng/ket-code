const a = require("./a");
function bar() { return a.foo ? 42 : 7; }
module.exports = { bar };
