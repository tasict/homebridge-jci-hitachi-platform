// Keeps CHANGELOG.md in step with the releases, see RELEASING.md. The version is the one in package.json.
// Usage: node scripts/changelog.js check     fails when there is nothing to release (npm's preversion)
//        node scripts/changelog.js release   moves [Unreleased] into a section for the version (npm's version)
//        node scripts/changelog.js notes     prints the version's section, for its GitHub Release
const fs = require('fs'), path = require('path');
const FILE = path.join(__dirname, '..', 'CHANGELOG.md');
const { version } = require('../package.json');

const UNRELEASED_HEADING = /^## \[Unreleased\]$/m;
const UNRELEASED_LINK = /^\[Unreleased\]: (.+\/compare\/)v(.+)\.\.\.HEAD$/m;

// Entries of a prerelease stay under [Unreleased] until the version itself is out.
const isPrerelease = version.includes('-');
const text = fs.readFileSync(FILE, 'utf8');

function fail(message) {
  console.error(`CHANGELOG.md: ${message}`);
  process.exit(1);
}

// What is under a heading, up to the next one or the links at the end of the file.
function section(name) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${name}]`)) + 1;
  if (start === 0) {
    return '';
  }
  const length = lines.slice(start).findIndex((line) => /^(## |\[[^\]]+\]: )/.test(line));
  return lines.slice(start, length < 0 ? undefined : start + length).join('\n').trim();
}

function check() {
  if (!UNRELEASED_HEADING.test(text) || !UNRELEASED_LINK.test(text)) {
    fail('the [Unreleased] heading or its link at the end of the file is missing.');
  }
  if (section('Unreleased') === '') {
    fail('there is nothing under [Unreleased]. Describe the changes there first.');
  }
}

function release() {
  if (isPrerelease) {
    return;
  }
  check();
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  fs.writeFileSync(FILE, text
    .replace(UNRELEASED_HEADING, `## [Unreleased]\n\n## [${version}] - ${date}`)
    .replace(UNRELEASED_LINK, `[Unreleased]: $1v${version}...HEAD\n[${version}]: $1v$2...v${version}`));
}

function notes() {
  const entries = section(version) || (isPrerelease && section('Unreleased'));
  if (!entries) {
    fail(`there is no section for ${version}.`);
  }
  console.log(entries);
}

const command = { check, release, notes }[process.argv[2]];
if (!command) {
  console.error('Usage: node scripts/changelog.js check|release|notes');
  process.exit(1);
}
command();
