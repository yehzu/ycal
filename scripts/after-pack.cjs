// electron-builder's afterPack: a file named in extraResources that is not
// there costs one log line and the build still succeeds. Without its own
// ffmpeg yCal records with the installed one and loses sound, so stop here.
const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const file = path.join(app, 'Contents', 'Resources', 'native', 'ycal-ffmpeg');
  let st = null;
  try { st = fs.statSync(file); } catch { /* reported below */ }
  if (!st || !st.isFile() || st.size < 1_000_000 || (st.mode & 0o111) === 0) {
    throw new Error(`${file} is missing or not a program: run \`npm run build:native:ffmpeg\``);
  }
};
