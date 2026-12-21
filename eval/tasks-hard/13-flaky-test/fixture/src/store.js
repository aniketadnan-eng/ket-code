const fs = require("node:fs");
function save(data){ fs.writeFile("out.txt", data, () => {}); }
module.exports = { save };
