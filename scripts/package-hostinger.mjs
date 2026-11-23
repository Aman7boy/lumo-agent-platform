/**
 * Build the production artifact for Hostinger shared hosting.
 *
 * Output: artifacts/lumo-hostinger.tar.gz containing only what the server
 * needs at runtime (compiled server + built client + migrations + manifests).
 * node_modules is installed on the server with `npm ci --omit=dev`.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outDir = path.join(root, 'artifacts');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

console.log('==> building');
execSync('npm run build', { stdio: 'inherit', cwd: root });

console.log('==> staging');
const stage = path.join(outDir, 'hostinger-stage');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

const include = [
  'dist',
  'package.json',
  'package-lock.json',
  '.env.production.example',
  'Dockerfile',
];
for (const entry of include) {
  const src = path.join(root, entry);
  if (!fs.existsSync(src)) {
    console.warn(`skip missing ${entry}`);
    continue;
  }
  fs.cpSync(src, path.join(stage, entry), { recursive: true });
}

// Minimal README for the server operator.
fs.writeFileSync(
  path.join(stage, 'DEPLOY-README.txt'),
  [
    `Lumo ${pkg.version} — production artifact`,
    '',
    '1. Upload contents of this folder to the Node.js application root.',
    '2. Run: npm ci --omit=dev',
    '3. Create .env from .env.production.example and fill MASTER_KEY/SESSION_SECRET.',
    '4. Startup file: dist/server/index.js',
    '5. Restart the Node.js application from hPanel.',
    '',
    'Health check: GET /health',
  ].join('\n'),
);

const archive = path.join(outDir, 'lumo-hostinger.tar.gz');
fs.rmSync(archive, { force: true });
execSync(`tar -czf ${JSON.stringify(archive)} -C ${JSON.stringify(stage)} .`, { stdio: 'inherit' });
fs.rmSync(stage, { recursive: true, force: true });
console.log('==> artifact:', archive);
