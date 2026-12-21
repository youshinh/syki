import fs from 'node:fs';
import path from 'node:path';

function checkBackendProxyPresent(repoRoot) {
  const proxyPath = path.join(repoRoot, 'frontend', 'js', 'backend_proxy.js');
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(proxyPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/backend_proxy.js not created yet (#04)' };
  }
  const src = fs.readFileSync(proxyPath, 'utf8');
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
  const idxProxy = html.indexOf('js/backend_proxy.js');
  const idxPlatform = html.indexOf('js/platform.js');
  const hasPostMessage = /postMessage|webview\.postMessage/i.test(src);
  const ok = idxProxy >= 0 && idxPlatform > idxProxy && hasPostMessage;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    detail: ok ? 'backend_proxy.js present and ordered before platform.js' : `proxyOrder=${idxProxy}<${idxPlatform}, hasPostMessage=${hasPostMessage}`,
  };
}

function extractMatchMethodArms(src, relPath) {
  const dispatchStart = src.indexOf('match req.method.as_str()');
  if (dispatchStart === -1) {
    return { error: `could not locate match req.method.as_str() in ${relPath}` };
  }
  const openBrace = src.indexOf('{', dispatchStart);
  if (openBrace === -1) {
    return { error: `malformed match req.method.as_str() block in ${relPath}` };
  }

  let depth = 0;
  let endIdx = -1;
  let inStr = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx === -1) {
    return { error: `unterminated match req.method.as_str() block in ${relPath}` };
  }

  const dispatchBlock = src.slice(openBrace + 1, endIdx);
  let topLevel = '';
  let subDepth = 0;
  inStr = false;
  inLineComment = false;
  inBlockComment = false;
  for (let i = 0; i < dispatchBlock.length; i += 1) {
    const ch = dispatchBlock[i];
    const next = dispatchBlock[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        if (subDepth === 0) topLevel += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (subDepth === 0) topLevel += ch;
      if (ch === '\\') {
        i += 1;
        if (subDepth === 0 && i < dispatchBlock.length) topLevel += dispatchBlock[i];
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      if (subDepth === 0) topLevel += ch;
      continue;
    }
    if (ch === '{') {
      subDepth += 1;
      continue;
    }
    if (ch === '}') {
      if (subDepth > 0) subDepth -= 1;
      continue;
    }
    if (subDepth === 0) topLevel += ch;
  }

  const arms = [];
  const armRe = /"([A-Za-z0-9_]+)"\s*(?:\||=>)/g;
  let armMatch;
  while ((armMatch = armRe.exec(topLevel)) !== null) {
    arms.push(armMatch[1]);
  }
  return { arms };
}

function extractRpcRouteDescriptors(src) {
  const methods = [];
  const newRe = /RpcRoute::new\(\s*"([^"]+)"/g;
  let m;
  while ((m = newRe.exec(src))) methods.push(m[1]);
  const structRe = /RpcRoute\s*\{\s*method:\s*"([^"]+)"/g;
  while ((m = structRe.exec(src))) methods.push(m[1]);
  return methods;
}

export function checkBackendProxyRpcParity(repoRoot) {
  const proxyPath = path.join(repoRoot, 'frontend', 'js', 'backend_proxy.js');
  const legacyRpcPath = path.join(repoRoot, 'crates', 'syki-win', 'src', 'rpc_dispatch.rs');
  const domainsDir = path.join(repoRoot, 'crates', 'syki-win', 'src', 'rpc_dispatch', 'domains');
  if (!fs.existsSync(proxyPath)) {
    return { ok: false, status: 'fail', detail: 'missing frontend/js/backend_proxy.js' };
  }
  const hasDomainsDir = fs.existsSync(domainsDir) && fs.statSync(domainsDir).isDirectory();
  if (!hasDomainsDir && !fs.existsSync(legacyRpcPath)) {
    return { ok: false, status: 'fail', detail: 'missing crates/syki-win/src/rpc_dispatch/domains/ (and legacy rpc_dispatch.rs)' };
  }
  const proxySrc = fs.readFileSync(proxyPath, 'utf8');
  const keptMatch = proxySrc.match(/const\s+KEPT_METHODS\s*=\s*Object\.freeze\(\s*\[([\s\S]*?)\]\s*\)/);
  if (!keptMatch) {
    return { ok: false, status: 'fail', detail: 'could not locate KEPT_METHODS in frontend/js/backend_proxy.js' };
  }
  const keptMethods = [...keptMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  if (keptMethods.length === 0) {
    return { ok: false, status: 'fail', detail: 'KEPT_METHODS in frontend/js/backend_proxy.js is empty' };
  }

  const handled = new Set();
  const sources = [];
  let usesCoreRouter = false;

  if (hasDomainsDir) {
    const domainFiles = fs
      .readdirSync(domainsDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && !ent.name.startsWith('.') && ent.name !== 'mod.rs' && ent.name.endsWith('.rs'))
      .map((ent) => ent.name)
      .sort();
    for (const f of domainFiles) {
      const src = fs.readFileSync(path.join(domainsDir, f), 'utf8');
      if (src.includes('dispatch_core_rpc(')) usesCoreRouter = true;
      for (const method of extractRpcRouteDescriptors(src)) handled.add(method);
    }
    sources.push(`crates/syki-win/src/rpc_dispatch/domains/*.rs (${domainFiles.length} domain(s))`);
  } else {
    const rpcSrc = fs.readFileSync(legacyRpcPath, 'utf8');
    if (rpcSrc.includes('dispatch_core_rpc(')) usesCoreRouter = true;
    const winParsed = extractMatchMethodArms(rpcSrc, 'crates/syki-win/src/rpc_dispatch.rs');
    if (winParsed.error) {
      return { ok: false, status: 'fail', detail: winParsed.error };
    }
    for (const arm of winParsed.arms) handled.add(arm);
    sources.push('crates/syki-win/src/rpc_dispatch.rs');
  }

  if (usesCoreRouter) {
    const coreRouterRel = 'crates/syki-core/src/rpc_router.rs';
    const coreRouterPath = path.join(repoRoot, 'crates', 'syki-core', 'src', 'rpc_router.rs');
    if (!fs.existsSync(coreRouterPath)) {
      return { ok: false, status: 'fail', detail: `missing ${coreRouterRel} referenced by dispatch_core_rpc` };
    }
    const coreParsed = extractMatchMethodArms(fs.readFileSync(coreRouterPath, 'utf8'), coreRouterRel);
    if (coreParsed.error) {
      return { ok: false, status: 'fail', detail: coreParsed.error };
    }
    for (const arm of coreParsed.arms) handled.add(arm);
    sources.push(coreRouterRel);
  }

  const sourceList = sources.join(' and ');
  const missing = keptMethods.filter((name) => !handled.has(name));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0
      ? `all ${keptMethods.length} KEPT_METHODS entries have dispatch routes in ${sourceList}`
      : `missing dispatch route(s) in ${sourceList} (${missing.length}): ${missing.join(', ')}`,
  };
}

function checkFixturesValid(repoRoot) {
  const fx = path.join(repoRoot, 'evals', 'fixtures');
  const probs = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(fx, 'config_v1_legacy.json'), 'utf8'));
    if (!cfg.general || !cfg.semantic || !cfg.ocr || !cfg.gitSync) probs.push('config_v1_legacy.json missing expected sections');

    const s17 = path.join(fx, 'scraps', '2026-09-17.md');
    const s15 = path.join(fx, 'scraps', '2026-09-15.md');
    if (!fs.existsSync(s17) || !fs.existsSync(s15)) probs.push('UTF-8 scrap fixtures missing');

    const sjis = fs.readFileSync(path.join(fx, 'scraps', 'shift_jis_note.md'));
    const decodedUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(sjis);
    if (!decodedUtf8.includes('\uFFFD')) probs.push('shift_jis_note.md unexpectedly valid UTF-8');

    const chunksPath = path.join(fx, 'semindex', 'chunks.jsonl');
    const vecsPath = path.join(fx, 'semindex', 'vectors.bin');
    const man = JSON.parse(fs.readFileSync(path.join(fx, 'semindex', 'manifest.json'), 'utf8'));
    const vecs = fs.readFileSync(vecsPath);
    if (vecs.subarray(0, 4).toString('ascii') !== 'MDSV') probs.push('vectors.bin bad magic');
    if (vecs.readUInt32LE(4) !== 1 || vecs.readUInt32LE(8) !== 4) probs.push('vectors.bin bad header');
    if (vecs.length !== 16 + man.vecs * man.dim * 4) probs.push('vectors.bin size mismatch');
    if (fs.statSync(chunksPath).size !== man.metas_bytes) probs.push('manifest.json metas_bytes mismatch');

    const ipc = JSON.parse(fs.readFileSync(path.join(fx, 'ipc_auth_vectors.json'), 'utf8'));
    if (!Array.isArray(ipc.cases) || ipc.cases.length < 8) probs.push('ipc_auth_vectors.json incomplete');

    const wav = fs.readFileSync(path.join(fx, 'audio', 'tone_44100_stereo.wav'));
    if (wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') probs.push('audio wav bad header');

    const png = fs.readFileSync(path.join(fx, 'images', 'sample_ocr.png'));
    if (!png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) probs.push('sample_ocr.png bad magic');
  } catch (err) {
    probs.push(err.message);
  }
  return {
    ok: probs.length === 0,
    status: probs.length === 0 ? 'pass' : 'fail',
    detail: probs.length === 0 ? 'all 7 fixture sets valid' : probs.join('; '),
  };
}


export function run(repoRoot) {
  return {
    'seam.backend_proxy_present': checkBackendProxyPresent(repoRoot),
    'seam.backend_proxy_rpc_parity': checkBackendProxyRpcParity(repoRoot),
    'fixtures.v1_valid': checkFixturesValid(repoRoot),
  };
}
