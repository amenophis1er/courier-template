import type { Env } from "./env";
import { server } from "./server";
import { scheduled } from "./jobs/scheduled";
import { queue } from "./jobs/queue";
import { email } from "./jobs/email";

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => server.fetch(req, env, ctx),
  scheduled,
  queue,
  email,
} satisfies ExportedHandler<Env>;
