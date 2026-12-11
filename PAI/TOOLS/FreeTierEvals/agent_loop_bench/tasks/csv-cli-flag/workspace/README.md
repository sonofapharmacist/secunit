# sales-cli

Summarises a sales CSV.

    bun src/cli.ts data/sales.csv

prints total revenue and row count.

## Wanted (not implemented yet)

- `--group-by <column>`: print one line per distinct value of `<column>`, `value<TAB>revenue`,
  sorted by revenue descending, ties broken by value ascending. Revenue is `units * price`,
  printed with exactly two decimals.
- `--format json`: print JSON instead of text. Without `--group-by`:
  `{"rows": N, "revenue": R}`. With `--group-by`: an array of `{"key": value, "revenue": R}` in
  the same order as the text output. `R` is a number rounded to 2 decimals.
- Unknown column for `--group-by` → message on stderr containing `unknown column`, exit code 2.
- Flags may appear before or after the file path.
