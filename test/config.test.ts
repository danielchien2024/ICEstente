import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, defaultDataDir, loadConfig } from '../src/config.ts';

describe('config', () => {
  it('applies defaults, resolves portable DATA_DIR, parses authorizers/ICE/Admin, and hides secrets', () => {
    const def = loadConfig({}, 'linux', '/home/alice');
    assert.equal(def.botName, 'ICEstente');
    assert.equal(def.dmLang, 'pt');
    assert.equal(def.unauthorizedGroupAction, 'leave');
    assert.equal(def.rejectCalls, true);
    assert.equal(def.logMessageContent, false);
    assert.equal(def.monthlyBudgetUsd, 100);
    assert.equal(def.dbPath, '/home/alice/.local/share/icestente/icestente.db');
    assert.equal(def.budgetDbPath, '/home/alice/.local/share/icestente/budget.db');
    assert.equal(def.wa.sessionDbPath, '/home/alice/.local/share/icestente/wa-session.db');

    assert.equal(defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u'), 'C:\\Users\\u\\AppData\\Local\\ICEstente');
    assert.equal(defaultDataDir({ XDG_DATA_HOME: '/var/lib/ice' }, 'linux', '/home/u'), '/var/lib/ice/icestente');
    assert.equal(defaultDataDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/ICEstente');

    const cfg = loadConfig(
      {
        AUTHORIZED_NUMBERS: '+55 (11) 99999-1111, 5511999992222, 123456789@lid',
        ICE_ID: '5511999992222',
        ADMIN_NUMBERS: '+55 (11) 99999-1111, 123456789@lid',
        GEMINI_API_KEY: 'secret-never-serialized',
        MONTHLY_BUDGET_USD: '0',
      },
      'linux',
      '/tmp',
    );
    assert.equal(cfg.hasApiKey, true);
    assert.equal(JSON.stringify(cfg).includes('secret-never-serialized'), false);
    assert.equal(cfg.iceId, '5511999992222');
    assert.deepEqual([...cfg.admins].sort(), ['123456789@lid', '5511999991111']);
    assert.equal(cfg.monthlyBudgetUsd, 0);
  });

  it('fails fast on invalid timezone, budget, ICE_ID, or Admin membership/collision', () => {
    assert.throws(
      () =>
        loadConfig({
          AUTHORIZED_NUMBERS: '5511999991111, 5511999992222',
          ICE_ID: '5511999992222',
          ADMIN_NUMBERS: '5511999992222, 5511000000000',
          TIMEZONE: 'Mars/Olympus',
          MONTHLY_BUDGET_USD: '-5',
        }),
      (err: unknown) =>
        err instanceof ConfigError &&
        err.problems.some((p) => p.includes('ADMIN_NUMBERS') && p.includes('ICE_ID')) &&
        err.problems.some((p) => p.includes('ADMIN_NUMBERS') && p.includes('AUTHORIZED_NUMBERS')) &&
        err.problems.length >= 4,
    );
  });
});
