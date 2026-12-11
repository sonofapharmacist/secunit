import { createApp } from "./app";
const app = createApp();
Bun.serve({ port: Number(process.env.PORT ?? 3000), fetch: app.fetch });
