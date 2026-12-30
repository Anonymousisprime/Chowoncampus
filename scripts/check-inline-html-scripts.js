"use strict";

const fs = require("node:fs");
const vm = require("node:vm");

const files = process.argv.slice(2);
if (!files.length) {
  console.error("Pass at least one HTML file to validate.");
  process.exit(2);
}

for (const file of files) {
  const html = fs.readFileSync(file, "utf8");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  let checked = 0;
  for (const match of scripts) {
    if (/\bsrc\s*=/.test(match[1])) continue;
    const source = match[2].trim();
    if (!source) continue;
    new vm.Script(source, { filename: file + "#inline-script-" + (++checked) });
  }
  console.log(file + ": checked " + checked + " inline script(s).");
}
