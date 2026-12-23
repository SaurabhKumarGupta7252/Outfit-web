import { AsyncLocalStorage } from 'node:async_hooks';

const credentials = new AsyncLocalStorage();
export const withProviderCredential = (credential, fn) => credentials.run(credential, fn);
export function providerApiKey(provider, environmentKey) {
  const current = credentials.getStore();
  if (current) {
    if (current.provider !== provider) throw new Error('Provider credential mismatch.');
    return current.apiKey;
  }
  return process.env[environmentKey];
}
