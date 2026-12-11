/**
 * Service passwords the user chose to keep, in sessionStorage: this tab only, gone when it closes.
 * Keyed by service id, which stays the same across relaunches.
 */
const STORAGE_PREFIX = 'inference-service-password';
const REMEMBER_OFF_KEY = 'inference-service-password-remember-off';

const storageKey = (serviceId: string) => `${STORAGE_PREFIX}-${serviceId}`;

// sessionStorage can be missing or throw (SSR, blocked storage); keeping the password is a convenience only.
function withSessionStorage<T>(fallback: T, access: (storage: Storage) => T): T {
  try {
    return access(window.sessionStorage);
  } catch {
    return fallback;
  }
}

export const readSavedServicePassword = (serviceId: string): string =>
  withSessionStorage('', (storage) => storage.getItem(storageKey(serviceId)) ?? '');

export const forgetSavedServicePassword = (serviceId: string): void =>
  withSessionStorage(undefined, (storage) => storage.removeItem(storageKey(serviceId)));

/** Keeps the password a service was just launched with, or drops a stale one when the user opted out. */
export function storeLaunchedServicePassword(serviceId: string, password: string | undefined, remember: boolean) {
  if (remember && password) {
    withSessionStorage(undefined, (storage) => storage.setItem(storageKey(serviceId), password));
    return;
  }
  forgetSavedServicePassword(serviceId);
}

export const readRememberServicePassword = (): boolean =>
  withSessionStorage(true, (storage) => storage.getItem(REMEMBER_OFF_KEY) === null);

export const writeRememberServicePassword = (remember: boolean): void =>
  withSessionStorage(undefined, (storage) =>
    remember ? storage.removeItem(REMEMBER_OFF_KEY) : storage.setItem(REMEMBER_OFF_KEY, '1')
  );
