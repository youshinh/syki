import fs from 'node:fs';
import path from 'node:path';

export function resolveSykiCliBin() {
  const envPath = (process.env.SYKI_CLI_PATH || '').trim();
  if (envPath) {
    const resolvedEnv = path.resolve(envPath);
    if (fs.existsSync(resolvedEnv)) return resolvedEnv;
    throw new Error(`SYKI_CLI_PATH points to a missing binary: ${resolvedEnv}`);
  }
  const candidates = [
    path.resolve('target/release/syki-cli.exe'),
    path.resolve('target/debug/syki-cli.exe'),
  ];
  if (process.platform !== 'win32') {
    candidates.push(
      path.resolve('target/release/syki-cli'),
      path.resolve('target/debug/syki-cli'),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `syki-cli binary not found. Set SYKI_CLI_PATH or build one of: ${candidates.join(', ')}`,
  );
}
