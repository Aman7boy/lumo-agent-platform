import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const src = path.join(root, 'server', 'db', 'migrations');
const dest = path.join(root, 'dist', 'server', 'db', 'migrations');

if (!fs.existsSync(src)) {
  console.error('migrations source missing:', src);
  process.exit(1);
}
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.cpSync(src, dest, { recursive: true });
console.log('copied migrations ->', dest);

// The OCR engine reads its traineddata from server/assets/tessdata; ship it with
// the build so a production start does not depend on the source tree.
const tessdata = path.join(root, 'server', 'assets', 'tessdata');
const tessdataDest = path.join(root, 'dist', 'server', 'assets', 'tessdata');
if (fs.existsSync(tessdata)) {
  fs.mkdirSync(tessdataDest, { recursive: true });
  fs.cpSync(tessdata, tessdataDest, { recursive: true });
  console.log('copied tessdata ->', tessdataDest);
}