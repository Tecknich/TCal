// Adds (or replaces) a version of the iPhone app in sidestore/source.json,
// the SideStore/AltStore source. Run by .github/workflows/ios.yml after it
// attaches Calendar.ipa to a GitHub release.
//
//   node sidestore/update-source.mjs <version> <build> <downloadURL> <ipa path> [notes]
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [version, buildVersion, downloadURL, ipa, notes] = process.argv.slice(2);
if (!version || !buildVersion || !downloadURL || !ipa) {
  console.error("usage: update-source.mjs <version> <build> <downloadURL> <ipa path> [notes]");
  process.exit(2);
}

const file = join(dirname(fileURLToPath(import.meta.url)), "source.json");
const source = JSON.parse(readFileSync(file, "utf8"));
const app = source.apps.find((a) => a.bundleIdentifier === "com.tecknich.tcal");
if (!app) throw new Error("source.json has no com.tecknich.tcal app");

const entry = {
  version,
  buildVersion,
  date: new Date().toISOString(),
  localizedDescription: notes || `Calendar ${version}`,
  downloadURL,
  size: statSync(ipa).size,
  minOSVersion: "16.0",
};
// Newest first; a rebuild of the same version replaces its entry.
app.versions = [entry, ...app.versions.filter((v) => v.version !== version)];
writeFileSync(file, JSON.stringify(source, null, 2) + "\n");
console.log(`source.json: Calendar ${version} (${buildVersion}), ${entry.size} bytes`);
