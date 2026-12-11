# Expression evaluator

Implement `src/expr.ts`:

```ts
export class ExprError extends Error { pos: number }   // pos = 0-based index into the source
export function evaluate(src: string, vars?: Record<string, number>): number;
```

Grammar (whitespace allowed between tokens):

- Numbers: `12`, `3.5`, `.5`, `1e3`, `2.5E-2`. No leading `+` in the literal itself.
- Variables: `[A-Za-z_][A-Za-z0-9_]*`. Unknown variable → `ExprError` at the variable's start.
- Operators, lowest to highest precedence:
  1. `+` `-` (left-assoc)
  2. `*` `/` `%` (left-assoc). `%` is the remainder with the sign of the dividend (like JS).
  3. unary `-` and `+` (prefix, may repeat: `--3` is 3)
  4. `^` exponent, **right-assoc**, and binds tighter than unary minus on its left: `-2^2` is -4,
     but `2^-1` is 0.5 (unary allowed on the right of `^`).
- Parentheses.
- Functions: `min(a, b, ...)`, `max(a, b, ...)` (1+ args), `abs(x)`, `sqrt(x)` (exactly 1 arg).
  Wrong arg count → `ExprError` at the function name's start. Unknown function → `ExprError` at its name.
  A name followed by `(` is always a function call.
- Division or `%` by zero → `ExprError` at the operator's position.
- `sqrt` of a negative → `ExprError` at the `sqrt` name.
- Any syntax error (unexpected token, unbalanced parens, trailing input, empty input) → `ExprError`
  whose `pos` is the index of the offending character (for unexpected end of input: `src.length`).
