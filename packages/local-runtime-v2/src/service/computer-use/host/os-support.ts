import { release } from 'node:os';

/** The standalone macOS component declares LSMinimumSystemVersion 13.0 (Darwin 22). */
const MIN_DARWIN_MAJOR = 22;

export function isComputerUseOsSupported(
  platform: NodeJS.Platform = process.platform,
  kernelRelease: string = release(),
  options: { readonly desktopHost?: boolean } = {},
): boolean {
  if (options.desktopHost && platform !== 'darwin' && platform !== 'win32') {
    return false;
  }
  if (platform !== 'darwin') return true;
  const major = Number.parseInt(kernelRelease, 10);
  return !Number.isSafeInteger(major) || major >= MIN_DARWIN_MAJOR;
}
