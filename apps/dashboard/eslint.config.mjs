import nextVitals from 'eslint-config-next/core-web-vitals'
import { readableErrorMessageRule } from '../../eslint-rules/readable-error-message.mjs'

/** Next `__barrel_optimize__` omits these Effect exports — see next.config.mjs. */
const effectBarrelUnsafeMessage =
  'Next barrel-optimizes effect and does not re-export catchAll/either. Use Effect.catch, Effect.catchTag, or Effect.orElseSucceed for recovery.'

/** Effect 4 Fail payloads live on cause.reasons; only effect-exit-message.ts may read cause shape. */
const effectCauseShapeMessage =
  'Read Effect Fail payloads through firstEffectFailureError / effectCauseFailNodes in src/lib/effect-exit-message.ts. Direct cause.failures / cause.reasons access silently misses the other Effect cause shape. If this is not an Effect cause, disable with a comment naming the type.'

const config = [
  ...nextVitals,
  {
    plugins: {
      clawql: { rules: { 'readable-error-message': readableErrorMessageRule } },
    },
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
        {
          property: 'failures',
          message: effectCauseShapeMessage,
        },
        {
          property: 'reasons',
          message: effectCauseShapeMessage,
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
      'clawql/readable-error-message': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[computed=true][property.value='failures']",
          message: effectCauseShapeMessage,
        },
        {
          selector: "MemberExpression[computed=true][property.value='reasons']",
          message: effectCauseShapeMessage,
        },
        {
          selector: "BinaryExpression[operator='in'][left.value='failures']",
          message: effectCauseShapeMessage,
        },
        {
          selector: "BinaryExpression[operator='in'][left.value='reasons']",
          message: effectCauseShapeMessage,
        },
      ],
    },
  },
  {
    files: ['src/lib/effect-exit-message.ts'],
    rules: {
      // Owner module may read cause shape; barrel ban stays on the shared block above.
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
      'no-restricted-syntax': 'off',
    },
  },
]

export default config
