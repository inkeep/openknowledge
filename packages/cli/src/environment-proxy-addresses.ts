export function environmentProxies(env: NodeJS.ProcessEnv) {
  const http = env.http_proxy || env.HTTP_PROXY;
  return { http, https: env.https_proxy || env.HTTPS_PROXY || http };
}
