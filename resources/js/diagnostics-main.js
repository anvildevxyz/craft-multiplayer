// The script of the "Test connection" button (cp-diagnostics.js): the loader (loader.js) loads it at the
// first click and calls run() for the button's box.
import { runDiagnostics } from './diagnostics.js';

window.CraftMultiplayerDiagnostics = { run: runDiagnostics };
