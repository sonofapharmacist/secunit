# JSON Patch (RFC 6902) + JSON Pointer (RFC 6901)

Implement `src/patch.ts`:

```ts
export class PatchError extends Error { index: number }  // index of the failing operation
export function applyPatch<T>(doc: T, ops: Op[]): T;
```

- Operations: `add`, `remove`, `replace`, `move`, `copy`, `test`, exactly as RFC 6902 defines them.
- Paths are JSON Pointers (RFC 6901): `""` is the whole document, `~1` decodes to `/`, `~0` to `~`
  (decode `~1` before `~0`, so `~01` means the key `~1`).
- Arrays: `add` at index `n` inserts (shifts the rest), `-` means append. Index must be a canonical
  non-negative integer (`0`, `12`; not `01`, `-1`, `1.0`) and `<= length` for `add`, `< length` otherwise.
- `add` on an object member that exists replaces it. `replace`/`remove` require the target to exist.
- `move`: `from` must not be a proper prefix of `path` (can't move a value into its own child).
- `test`: deep equality (objects key-order-insensitive, arrays order-sensitive, `1` ≠ `"1"`).
- **Atomic:** if any operation fails, throw `PatchError` with that op's `index` and leave the input
  document completely untouched. The input is never mutated, even on success: return a new value.
- Unknown `op` or missing required members (`path`, `value`, `from`) → `PatchError` for that op.
