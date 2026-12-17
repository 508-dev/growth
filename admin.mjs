import { isNative } from './native.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { provision, validate } from './config.mjs';

const setupAttemptLimit = 5;
const hash = value => createHash('sha256').update(value).digest('hex');

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function remove(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function writePrivate(path, contents) {
  const temp = path + '.' + randomBytes(12).toString('hex') + '.new';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    remove(temp);
    throw error;
  }
}

export function isPending(config) {
  return typeof config?.instanceId === 'string' && config.instanceId.trim() && config.instanceId.length <= 80
    && Array.isArray(config.brands) && config.brands.length === 0
    && Array.isArray(config.users) && config.users.length === 0;
}

export function issueSetupCode(dir, instanceId, clock = Date.now) {
  const code = randomBytes(24).toString('base64url');
  const expiresAt = clock() + 15 * 60_000;
  writePrivate(join(dir, 'setup-code.json'), JSON.stringify({ hash: hash(code), instanceId, expiresAt }));
  return code;
}

export function createAdmin({ dir, config, clock = Date.now }) {
  const configPath = join(dir, 'config.json');
  const setupPath = join(dir, 'setup-code.json');
  const attemptsPath = join(dir, 'setup-code-attempts.json');
  const tokenDir = join(dir, 'provider-tokens');
  const claimed = () => !isPending(config);

  function commit(next) {
    writePrivate(configPath, JSON.stringify(next, null, 2) + '\n');
    Object.assign(config, next);
  }

  function setup({ code, id, name, timezone }, HttpError) {
    if (claimed()) throw new HttpError(409, 'already_claimed', 'Postbox is already set up.');
    const saved = JSON.parse(readOptional(setupPath) ?? 'null');
    const invalidCode = () => new HttpError(403, 'invalid_setup_code', 'The setup code is invalid or expired.');
    if (!saved || saved.instanceId !== config.instanceId || !(saved.expiresAt > clock())) throw invalidCode();

    const previous = JSON.parse(readOptional(attemptsPath) ?? 'null');
    const attempts = previous?.hash === saved.hash ? previous.attempts : 0;
    if (attempts >= setupAttemptLimit) {
      throw new HttpError(429, 'setup_attempts_exhausted', 'Too many setup attempts. Generate a new setup code.');
    }
    if (typeof code !== 'string' || code.length !== 32 || hash(code) !== saved.hash) {
      writePrivate(attemptsPath, JSON.stringify({ hash: saved.hash, attempts: attempts + 1 }));
      throw invalidCode();
    }
    const next = { ...config, brands: [{ id, name, timezone }], users: [] };
    let token;
    try {
      token = provision(next, 'owner', 'owner', []);
    } catch (error) {
      throw new HttpError(400, 'invalid_input', error.message);
    }
    commit(next);
    // A cleanup failure must still return the owner token after config is committed.
    for (const path of [setupPath, attemptsPath]) {
      try { remove(path); } catch { /* Ownership already prevents replay. */ }
    }
    return { token };
  }

  function saveBrand({ id, name, timezone, overview, edit }, HttpError) {
    const existing = config.brands.find(brand => brand.id === id);
    if (edit === true && !existing) throw new HttpError(404, 'not_found', 'Brand not found.');
    if (edit !== true && existing) throw new HttpError(409, 'brand_exists', 'This brand ID already exists.');
    const brand = { ...existing, id, name, timezone };
    if (overview !== undefined) brand.overview = overview;
    const brands = existing ? config.brands.map(current => current.id === id ? brand : current) : [...config.brands, brand];
    const next = { ...config, brands };
    try {
      validate(next);
    } catch (error) {
      throw new HttpError(400, 'invalid_input', error.message);
    }
    commit(next);
    return { brand };
  }

  function tokenPath(provider, id) {
    if ((!['buffer', 'metricool'].includes(provider) && !isNative(provider)) || typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
      throw new Error('Invalid provider account.');
    }
    return join(tokenDir, provider + '-' + id);
  }

  function getToken(provider, id) {
    return readOptional(tokenPath(provider, id))?.trim() || undefined;
  }

  function setToken(provider, id, token, HttpError) {
    const path = tokenPath(provider, id);
    if (token === null) {
      remove(path);
    } else {
      if (typeof token !== 'string' || !token.trim() || token.length > 8192 || /[\x00-\x1f\x7f]/.test(token)) {
        throw new HttpError(400, 'invalid_input', 'Enter a valid provider token.');
      }
      mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
      writePrivate(path, token.trim() + '\n');
    }
    return { ok: true };
  }

  return { claimed, setup, saveBrand, getToken, setToken };
}
