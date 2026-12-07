// Copies the app version from public/manifest.json into the native builds so
// store builds always match the web release:
//   Android: versionName = "6.6.0", versionCode = 60600   (android/app/build.gradle)
//   iOS:     MARKETING_VERSION = 6.6.0, CURRENT_PROJECT_VERSION = 60600   (project.pbxproj)
// Run: npm run cap:version   (also runs before cap:sync and from version:set)
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'public', 'manifest.json'), 'utf8')).version;
const [maj, min, pat] = version.split('.').map(n => parseInt(n, 10) || 0);
const code = maj * 10000 + min * 100 + pat;

const gradlePath = path.join(root, 'android', 'app', 'build.gradle');
let g = fs.readFileSync(gradlePath, 'utf8');
const before = g;
g = g.replace(/versionCode\s+\d+/, `versionCode ${code}`).replace(/versionName\s+"[^"]*"/, `versionName "${version}"`);
if (g === before && !before.includes(`versionName "${version}"`)) {
    console.error('Could not find versionCode/versionName in android/app/build.gradle');
    process.exit(1);
}
fs.writeFileSync(gradlePath, g);
console.log(`Android version set to ${version} (versionCode ${code})`);

const pbxPath = path.join(root, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
if (fs.existsSync(pbxPath)) {
    let x = fs.readFileSync(pbxPath, 'utf8');
    if (!/MARKETING_VERSION = /.test(x)) { console.error('Could not find MARKETING_VERSION in project.pbxproj'); process.exit(1); }
    x = x.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`)
         .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${code};`);
    fs.writeFileSync(pbxPath, x);
    console.log(`iOS version set to ${version} (build ${code})`);
}
