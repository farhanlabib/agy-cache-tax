import fs from 'node:fs';
import path from 'node:path';
import { getCliSettingsPath, getPluginRoot } from './paths.js';
import { appendLog, loadGlobalConfig, saveGlobalConfig, writeJsonAtomic } from './store.js';

type StatusLineSettings = {
  type?: string;
  command?: string;
  enabled?: boolean;
  stack_with_default?: boolean;
};

type AgyCliSettings = Record<string, unknown> & {
  statusLine?: StatusLineSettings;
};

function isCacheTaxCommand(cmd: unknown): boolean {
  if (typeof cmd !== 'string') return false;
  if (/cache-tax[\\/]+scripts[\\/]+statusline\.js/i.test(cmd)) return true;
  const expectedScript = path.join(getPluginRoot(), 'scripts', 'statusline.js');
  return cmd.includes(expectedScript);
}

export function buildStatusLineEntry(): StatusLineSettings {
  const scriptPath = path.join(getPluginRoot(), 'scripts', 'statusline.js');
  const nodeBin = process.execPath;
  return {
    type: 'command',
    command: `"${nodeBin}" "${scriptPath}"`,
    stack_with_default: true,
    enabled: true,
  };
}

/**
 * Automatically register Cache Tax's status line in AGY CLI settings when the plugin loads,
 * without ever clobbering a user's own third-party custom statusLine command.
 */
export function ensureStatusLineAutoInstalled(): { changed: boolean; settingsPath: string } {
  const cfg = loadGlobalConfig();
  const settingsPath = getCliSettingsPath();
  if (!cfg.autoStatusLine || process.env.CACHE_TAX_NO_AUTO_STATUSLINE === '1') {
    return { changed: false, settingsPath };
  }

  let settings: AgyCliSettings = {};
  try {
    if (fs.existsSync(settingsPath)) {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as AgyCliSettings;
    }
  } catch {
    return { changed: false, settingsPath };
  }

  const existing = settings.statusLine;
  const desired = buildStatusLineEntry();

  // Respect any non-cache-tax custom statusLine script the user configured
  if (existing && typeof existing === 'object' && existing.command && !isCacheTaxCommand(existing.command)) {
    return { changed: false, settingsPath };
  }

  // Already configured identically
  if (
    existing &&
    existing.type === desired.type &&
    existing.command === desired.command &&
    existing.enabled === true &&
    existing.stack_with_default === true
  ) {
    return { changed: false, settingsPath };
  }

  settings.statusLine = desired;
  try {
    writeJsonAtomic(settingsPath, settings);
    appendLog(`auto-installed statusLine in ${settingsPath}`);
    return { changed: true, settingsPath };
  } catch (err) {
    appendLog(`auto-install statusLine failed: ${String(err)}`);
    return { changed: false, settingsPath };
  }
}

export function installStatusLineExplicit(uninstall: boolean): string {
  const settingsPath = getCliSettingsPath();
  const cfg = loadGlobalConfig();
  let settings: AgyCliSettings = {};
  try {
    if (fs.existsSync(settingsPath)) {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as AgyCliSettings;
    }
  } catch (err) {
    return `cache-tax: refused to modify malformed settings file ${settingsPath} (${String(err)}).`;
  }

  if (uninstall) {
    if (settings.statusLine && typeof settings.statusLine === 'object' && settings.statusLine.command && !isCacheTaxCommand(settings.statusLine.command)) {
      cfg.autoStatusLine = false;
      saveGlobalConfig(cfg);
      return `cache-tax: preserved custom third-party statusLine in ${settingsPath} (auto-statusline disabled).`;
    }
    delete settings.statusLine;
    writeJsonAtomic(settingsPath, settings);
    cfg.autoStatusLine = false;
    saveGlobalConfig(cfg);
    return `cache-tax: removed statusLine from ${settingsPath} (auto-statusline disabled).`;
  }

  const desired = buildStatusLineEntry();
  settings.statusLine = desired;
  writeJsonAtomic(settingsPath, settings);
  if (!cfg.autoStatusLine) {
    cfg.autoStatusLine = true;
    saveGlobalConfig(cfg);
  }
  return (
    `cache-tax: installed statusLine (stack_with_default: true) in ${settingsPath}\n` +
    `Command: ${desired.command}`
  );
}
