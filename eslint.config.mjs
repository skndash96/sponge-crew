import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'coverage/**', 'runs/**'] },
  ...tseslint.configs.recommended,
];
