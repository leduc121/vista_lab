'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readEnvironmentConfig, withEnvironmentConfig } = require('../environment-config');

const files = (map) => (file) => { if (!(file in map)) throw new Error('ENOENT'); return map[file]; };

test('an installed app reads only the connection values, user file before system file, environment first', () => {
  const user = JSON.stringify({ educationApi: ' https://user/api/v1 ', supabaseUrl: 'https://s', supabaseAnonKey: 'anon', mock: true, token: 'x' });
  const readFile = files({ [path.join('/u', 'environment.json')]: user, '/etc/x.json': JSON.stringify({ educationApi: 'https://system' }) });
  assert.deepEqual(readEnvironmentConfig('/u', { readFile, systemFile: '/etc/x.json' }), { educationApi: 'https://user/api/v1', supabaseUrl: 'https://s', supabaseAnonKey: 'anon' });
  assert.deepEqual(readEnvironmentConfig('/none', { readFile, systemFile: '/etc/x.json' }), { educationApi: 'https://system' });
  assert.deepEqual(readEnvironmentConfig('/none', { readFile: files({}), systemFile: '/etc/x.json' }), {});
  assert.equal(withEnvironmentConfig({ educationApi: 'https://env', supabaseUrl: '' }, { educationApi: 'https://file', supabaseUrl: 'https://s' }).educationApi, 'https://env');
});
