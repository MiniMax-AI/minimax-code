const pathAndProxy = new Set(['PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
const networkOptions = new Set([
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_USE_ENV_PROXY',
]);

/** 保留原始键名，部分 CLI 优先读小写代理。其余变量由各宿主显式指定。 */
export function filterHostEnvironment(
  source: NodeJS.ProcessEnv,
  allowed: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allowed.has(key) || networkOptions.has(key) || pathAndProxy.has(key.toUpperCase()))
      env[key] = value;
  }
  return env;
}
