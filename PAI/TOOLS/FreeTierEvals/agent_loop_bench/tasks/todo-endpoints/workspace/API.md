# Todo API

All bodies are JSON. Errors are `{"error": "<message>"}` with the status shown.

| Method | Path          | Status | Notes |
|--------|---------------|--------|-------|
| GET    | /todos        | 200    | array of todos, ordered by id ascending. Optional `?done=true` / `?done=false` filter |
| POST   | /todos        | 201    | body `{"title": string}`; returns the created todo |
| GET    | /todos/:id    | 200    | 404 if no such todo |
| PATCH  | /todos/:id    | 200    | body may contain `title` and/or `done`; returns the updated todo. 404 if missing |
| DELETE | /todos/:id    | 204    | empty body. 404 if missing |

Validation (status 400):
- `title` must be a non-empty string after trimming, at most 200 characters. Stored trimmed.
- `done` must be a boolean.
- PATCH with no recognised fields, or with unknown fields, is a 400.
- A body that isn't valid JSON is a 400.
- `:id` that isn't a positive integer is a 404.
- `?done=` with any value other than `true`/`false` is a 400.

Any other method on a known path is a 405. Unknown paths are 404.

A todo is `{"id": number, "title": string, "done": boolean}`. Ids start at 1 and are never reused.
