const fs = require("node:fs");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname,"../static/js/launch-board.js"),"utf8");
const fn = name => {
  const start=source.indexOf("  function "+name+"(");
  assert(start>=0);
  return source.slice(start,source.indexOf("\n  }",start)+4);
};
const ctx=vm.createContext({});
vm.runInContext(["esc","lookupOutcomeLabel","lookupProviderLabel","providerDailyTable","lookupProviderDetails"].map(fn).join("\n"),ctx);
const malicious = "<img src=x onerror=alert(1)>";
const html = ctx.lookupProviderDetails({experimental:{status:"not_found",response:{found:false}},
  apify:{status:"found",record:{fullName:malicious}}});
assert(!html.includes(malicious));
assert(html.includes("Found") && html.includes("No contact") && !html.includes("Review needed"));
assert(ctx.providerDailyTable([])==="");
const rows = [{provider:"apify_fallback",date:"2026-12-28",users:2,checks:10,success:7,not_found:3,failed:0,candidates_enriched:7}];
const table = ctx.providerDailyTable(rows);
assert(table.includes("Apify fallback") && table.includes("<td>10</td>"));
assert.equal((table.match(/<td>/g)||[]).length,8);
module.exports=ctx.providerDailyTable;
