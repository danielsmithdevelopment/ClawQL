import nextVitals from 'eslint-config-next/core-web-vitals'

/** Next `__barrel_optimize__` omits these Effect exports — see next.config.mjs. */
const effectBarrelUnsafeMessage =
  'Next barrel-optimizes effect and does not re-export catchAll/either. Use Effect.catch, Effect.catchTag, or Effect.orElseSucceed for recovery.'

const config = [
  ...nextVitals,
  {
    rules: {
      '@next/next/no-img-element': 'off',
      'no-restricted-properties': [
        'error',
        {
          object: 'Effect',
          property: 'catchAll',
          message: effectBarrelUnsafeMessage,
        },
        {
          object: 'Effect',
          property: 'either',
          message: effectBarrelUnsafeMessage,
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'effect',
              importNames: ['catchAll', 'either'],
              message: effectBarrelUnsafeMessage,
            },
            {
              name: 'effect/Effect',
              importNames: ['catchAll', 'either'],
              message: effectBarrelUnsafeMessage,
            },
          ],
        },
      ],
    },
  },
]

export default config
