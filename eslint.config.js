import js from '@eslint/js';
import ts from 'typescript-eslint';

const deny = (patterns) => ({ 'no-restricted-imports': ['error', { patterns }] });

export default ts.config(
  { ignores: ['dist', 'drizzle', 'scripts'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    // Modules may only reach each other through index.js, so any of them can become its own service.
    files: ['src/modules/**/*.ts'],
    rules: deny([{ regex: '^\\.\\./(?!\\.\\.)[^/]+/(?!index\\.js$)', message: 'Import another module through its index.js.' }]),
  },
  {
    files: ['src/platform/**/*.ts'],
    rules: deny([{ regex: 'modules/', message: 'The platform layer must not depend on modules.' }]),
  },
);
