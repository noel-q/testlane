// Narrow ESLint adoption (branch `eslint-hooks`, decision Riley 2026-08-26).
//
// TWO RULES ONLY: react-hooks/exhaustive-deps and react-hooks/rules-of-hooks.
// `pnpm build` is a full type gate and catches most of what a linter would.
// It cannot catch a useEffect with a missing dependency: that type-checks
// perfectly and misbehaves at runtime (stale closures, effects that do not
// re-run). With a 5,157-line state provider, 39 useFresh() consumers, and
// seven pre-existing exhaustive-deps suppressions written for a linter that
// never ran, that is the gap worth closing. It is the only gap in scope.
//
// BOTH RULES ARE `warn`, ON PURPOSE. A broad or failing config on an existing
// codebase produces hundreds of pre-existing violations, and the predictable
// outcome is that everyone switches it off -- which is worse than never having
// adopted one, because the repo then carries a config that lies about what is
// enforced. Do not promote these to `error` without a triage pass first.
//
// NOT A GATE. `pnpm build` remains the only gate (.cursor/rules/testlane-shared.mdc
// §2). next.config.ts sets `eslint.ignoreDuringBuilds: true` so `next build`
// does not run this; nothing in the CI config runs it either. Adding a second
// gate is out of scope and explicitly unwanted.
//
// DO NOT ADD: style rules, import ordering, formatting, `eslint-config-next`,
// or any `recommended` set. Any new rule needs its own decision.

import reactHooks from 'eslint-plugin-react-hooks'
import tsParser from '@typescript-eslint/parser'

/** Stub rule body. Used only so ESLint 9 can resolve disable-comments that
 *  name plugins this config does not load. The corresponding rules are NOT
 *  enabled — see plugins block. */
const stubRule = { meta: {}, create: () => ({}) }

export default [
  {
    ignores: ['.next/**', 'node_modules/**', 'next-env.d.ts', 'src/legacy/**'],
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    linterOptions: {
      // Keep the inventory to real hooks findings. Two existing suppressions
      // name rules this config does not enable (jsx-a11y/no-autofocus at
      // CasesScreen.tsx:1954, @next/next/no-img-element at
      // EntityAttachmentsPanel.tsx:493) and would otherwise show up as
      // unused-directive noise — or, under ESLint 9, as "rule not found"
      // errors. reportUnusedDisableDirectives off + stub plugins below.
      reportUnusedDisableDirectives: 'off',
    },
    plugins: {
      'react-hooks': reactHooks,
      // STUBS — not enabled in `rules`. Two pre-existing disable comments name
      // plugins this config does not load:
      //   jsx-a11y/no-autofocus          CasesScreen.tsx:1954
      //   @next/next/no-img-element      EntityAttachmentsPanel.tsx:493
      // ESLint 9 treats an unknown rule in an eslint-disable comment as an
      // error ("Definition for rule … was not found"). Registering empty
      // plugins makes those comments resolve. They are now INERT: the real
      // plugins are not loaded, so the comments do not suppress anything.
      // If you later add eslint-plugin-jsx-a11y or @next/eslint-plugin-next,
      // REMOVE these stubs first — otherwise they shadow the real plugin and
      // the disable comments silently start mattering again.
      'jsx-a11y': { rules: { 'no-autofocus': stubRule } },
      '@next/next': { rules: { 'no-img-element': stubRule } },
    },
    rules: {
      'react-hooks/exhaustive-deps': 'warn',
      'react-hooks/rules-of-hooks': 'warn',
    },
  },
]
