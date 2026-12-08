// One command to ship a version everywhere:
//   npm run release
// 1. runs the tests, 2. deploys hosting to plany.work, 3. commits any pending
// version files, 4. tags v<manifest version> and pushes main + the tag.
// The tag starts the GitHub Actions "Mobile release" workflow, which builds
// both apps and uploads them to Play internal testing and TestFlight.
// Run `npm run version:set x.y.z` and add the README entry first.
const { execSync } = require('child_process');
const path = require('path');
const root = path.join(__dirname, '..');
const run = (cmd) => { console.log(`\n> ${cmd}`); execSync(cmd, { stdio: 'inherit', cwd: root }); };
const out = (cmd) => execSync(cmd, { cwd: root }).toString().trim();

const version = require(path.join(root, 'public', 'manifest.json')).version;
const tag = `v${version}`;
if (out(`git tag --list ${tag}`)) { console.error(`${tag} already exists. Bump the version first: npm run version:set x.y.z`); process.exit(1); }
if (out('git rev-parse --abbrev-ref HEAD') !== 'main') { console.error('Release from the main branch.'); process.exit(1); }

run('npm test');
// v6.11.0: deleteAccount must exist before hosting rewrites to it.
run('firebase deploy --only functions:deleteAccount,hosting --project plany-waugs');
if (out('git status --porcelain')) {
    run('git add -A');
    run(`git commit -m "${tag}"`);
}
run(`git tag -a ${tag} -m "${tag}"`);
run(`git push origin main ${tag}`);
console.log(`\n${tag} is live on plany.work. Store builds: https://github.com/johnwaug-hub/plany/actions`);
