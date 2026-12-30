'use strict';

const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/', '.homeybuild/'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: globals.node },
    rules: {
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-shadow': 'error',
      // Both object to code that is right here: a starting value kept for the
      // reader, and an error rewritten into the one line Homey shows the user.
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      // A catch that only means "then not" is written on purpose here.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { args: 'after-used', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  {
    // Runs in the web view of the Homey app, not in Node.
    files: ['settings/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, module: 'readonly' } },
    rules: { 'no-var': 'off' },
  },
];
