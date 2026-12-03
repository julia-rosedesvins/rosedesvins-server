/**
 * One-shot upload of producer-profile UI assets from docs/ to S3.
 * Usage (from server/): npx ts-node -r dotenv/config scripts/upload-profile-assets.ts
 * Or: yarn upload:profile-assets
 */
import * as fs from 'fs';
import * as path from 'path';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

function loadEnvFromFile() {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

loadEnvFromFile();

const region = process.env.AWS_REGION;
const bucket = process.env.AWS_S3_BUCKET_NAME;
const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;

if (!region || !bucket || !accessKeyId || !secretAccessKey) {
  console.error('Missing AWS env vars (AWS_REGION, AWS_S3_BUCKET_NAME, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)');
  process.exit(1);
}

const docsRoot = path.join(__dirname, '..', '..', 'docs');

const ASSETS: Array<{ local: string; key: string }> = [
  { local: path.join(docsRoot, 'Classification Logos', 'Bio.png'), key: 'assets/classifications/bio.png' },
  { local: path.join(docsRoot, 'Classification Logos', 'HVE.png'), key: 'assets/classifications/hve.png' },
  {
    local: path.join(docsRoot, 'Classification Logos', 'Terra Vitis.png'),
    key: 'assets/classifications/terra-vitis.png',
  },
  {
    local: path.join(docsRoot, 'Classification Logos', 'Biodyvin.png'),
    key: 'assets/classifications/biodyvin.png',
  },
  {
    local: path.join(docsRoot, 'Classification Logos', 'Demeter.png'),
    key: 'assets/classifications/demeter.png',
  },
  {
    local: path.join(docsRoot, 'Classification Logos', 'Vigneron Independant.png'),
    key: 'assets/classifications/vigneron-independant.png',
  },
  { local: path.join(docsRoot, 'Country flags', 'British.png'), key: 'assets/flags/british.png' },
  { local: path.join(docsRoot, 'Country flags', 'France.png'), key: 'assets/flags/france.png' },
  { local: path.join(docsRoot, 'Country flags', 'Germany.png'), key: 'assets/flags/germany.png' },
  { local: path.join(docsRoot, 'Country flags', 'Italian.png'), key: 'assets/flags/italian.png' },
  { local: path.join(docsRoot, 'Country flags', 'Russian.png'), key: 'assets/flags/russian.png' },
  {
    local: path.join(docsRoot, 'Wine drop', 'Wine drop png', 'drop (1) 1.png'),
    key: 'assets/wine-drops/blanc.png',
  },
  {
    local: path.join(docsRoot, 'Wine drop', 'Wine drop png', 'drop (2) 1.png'),
    key: 'assets/wine-drops/rouge.png',
  },
  {
    local: path.join(docsRoot, 'Wine drop', 'Wine drop png', 'drop (3) 1.png'),
    key: 'assets/wine-drops/rose.png',
  },
  { local: path.join(docsRoot, 'New map icon.png'), key: 'assets/map/marker.png' },
];

async function main() {
  const client = new S3Client({
    region,
    credentials: { accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey! },
  });

  console.log(`Uploading ${ASSETS.length} assets to s3://${bucket} (${region})...\n`);

  for (const asset of ASSETS) {
    if (!fs.existsSync(asset.local)) {
      console.error(`MISSING: ${asset.local}`);
      process.exit(1);
    }
    const body = fs.readFileSync(asset.local);
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: asset.key,
        Body: body,
        ContentType: 'image/png',
      }),
    );
    const url = `https://${bucket}.s3.${region}.amazonaws.com/${asset.key}`;
    console.log(`OK  ${asset.key}\n    ${url}`);
  }

  console.log(`\nDone. Uploaded ${ASSETS.length} files.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
