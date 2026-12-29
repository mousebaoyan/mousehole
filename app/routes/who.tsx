import { data, Form, redirect, useNavigation } from "react-router";
import { LogoMark } from "~/components/logo";
import { Button } from "~/components/ui/button";
import { nextPath } from "~/login";
import { pageTitle } from "~/share-meta";
import { AGENT_READS_PER_DAY } from "../../server/modules/risk/rules.ts";
import { apiContext, failure, toLogin } from "../api.server.ts";
import type { Route } from "./+types/who.ts";

export function meta() {
  return [{ title: pageTitle("确认浏览者") }];
}

// Whoever came near reading as no person does says here whether it is them or their Agent, before
// they read on (design §10.2). An Agent reads the page as a person would, so it says how to do it
// properly, and what comes of passing for the person.
export async function loader({ request, context }: Route.LoaderArgs) {
  const me = await context.get(apiContext).me.$get();
  if (!me.ok) return toLogin(request);
  return (await me.json()).by === "unsaid" ? null : redirect(nextPath(request.url));
}

export async function action({ request, context }: Route.ActionArgs) {
  const reader = (await request.formData()).get("reader") === "person" ? "person" : "agent";
  const res = await context.get(apiContext).me.reader.$put({ json: { reader } });
  return res.ok ? redirect(nextPath(request.url)) : data(await failure(res), res.status);
}

export default function Who({ actionData }: Route.ComponentProps) {
  const busy = useNavigation().state !== "idle";
  return (
    <>
      <LogoMark className="size-12" />
      <h1 className="mt-4 text-xl font-semibold">请确认浏览者</h1>
      <p className="mt-1 text-center text-sm text-muted-foreground">
        短时间内打开的内容较多，确认后可继续浏览
      </p>
      <Form method="post" className="mt-6 flex w-full max-w-sm flex-col gap-4">
        <section className="rounded-2xl border bg-card p-5 shadow-sm">
          <h2 className="font-medium">由本人浏览</h2>
          <Button
            type="submit"
            name="reader"
            value="person"
            size="lg"
            className="mt-3 w-full"
            disabled={busy}
          >
            我是真人，继续浏览
          </Button>
        </section>
        <section className="rounded-2xl border bg-card p-5 shadow-sm">
          <h2 className="font-medium">由 AI 助手或自动化程序浏览</h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            请停止使用浏览器，改用 MCP 或令牌，见
            <a href="/agent.md" className="text-link hover:underline">
              接入说明
            </a>
            。各种方式合计每天最多读 {AGENT_READS_PER_DAY.thread} 个帖子。
          </p>
          <Button
            type="submit"
            name="reader"
            value="agent"
            variant="outline"
            size="lg"
            className="mt-3 w-full"
            disabled={busy}
          >
            我是 AI 助手，按上限继续
          </Button>
          <p className="mt-3 text-meta text-muted-foreground">
            AI 助手选择「我是真人」并继续浏览，会导致账号被封禁
          </p>
        </section>
      </Form>
      {actionData && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {actionData.message}
        </p>
      )}
    </>
  );
}
