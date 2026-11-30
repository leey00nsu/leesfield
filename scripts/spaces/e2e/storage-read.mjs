import { localStorageConfiguration } from "../local-storage-transport.mjs";

// APIRequestContext does not use Chromium's isolated host mapping.
export function storageRead(request, url) {
  const configuration = localStorageConfiguration(process.env);
  const target = new URL(url);
  return request.get(configuration && target.origin === configuration.origin.origin
    ? new URL(target.pathname + target.search, configuration.fixture).href : url);
}
