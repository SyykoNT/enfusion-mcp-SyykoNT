import { lstatSync, readdirSync } from "node:fs";

const found = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = `${dir}/${name}`;
    const st = lstatSync(path);
    if (st.isSymbolicLink()) found.push(path);
    else if (st.isDirectory()) walk(path);
    else if (!st.isFile() || st.nlink > 1) found.push(path);
  }
}

const dist = lstatSync("dist", { throwIfNoEntry: false });
if (dist && !dist.isDirectory()) found.push("dist");
else if (dist) walk("dist");

for (const path of found.slice(0, 10)) {
  console.error(`REFUSED dist holds a link: ${path} (run npm run clean when no client uses this folder)`);
}
if (found.length) process.exitCode = 1;
