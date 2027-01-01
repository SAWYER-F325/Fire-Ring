// Points a test at a home folder of its own, before it loads any of the bridge.
// Windows finds the home and the two app-data folders through its own variables;
// a test that set only HOME there would read, and write, the real ones.
import path from 'node:path';

export const WINDOWS = process.platform === 'win32';

export function useHome(home) {
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  });
}
