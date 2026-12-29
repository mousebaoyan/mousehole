import {
  Link2,
  LoaderCircle,
  Mail,
  MessageSquareCode,
  MessageCircle,
  Smartphone,
} from "~/components/icons";
import { pageTitle } from "~/share-meta";
import { useEffect, useEffectEvent, useState } from "react";
import { data, redirect } from "react-router";
import { apiContext, cookiesFrom } from "../api.server.ts";
import { browserApi } from "../browser-api.ts";
import { answered, useSending } from "../requests.ts";
import { AgentHint } from "~/components/agent-hint";
import { LogoMark } from "~/components/logo";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { nextPath } from "~/login";
import type { Route } from "./+types/login.ts";
import { BOT_NAME, SITE_NAME } from "../../server/platform/site.ts";

export function meta() {
  return [{ title: pageTitle("登录") }];
}

// The code this browser has, if it is still good. Confirmed while the page was away, it logs in.
export async function loader({ request, context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const methods = await (await api.auth.methods.$get()).json();
  if (!methods.code) return { methods, code: null, codeError: null };
  const res = await api.auth.code.$get();
  if (res.status === 410) {
    return data({ methods, code: null, codeError: null }, { headers: cookiesFrom(res) });
  }
  if (!res.ok) return { methods, code: null, codeError: (await res.json()).error.message };
  const state = await res.json();
  if (state.status === "confirmed")
    return redirect(nextPath(request.url), { headers: cookiesFrom(res) });
  return { methods, code: state, codeError: null };
}

export default function Login({ loaderData }: Route.ComponentProps) {
  const { methods } = loaderData;
  const first = methods.code ? "code" : methods.link ? "link" : "email";
  return (
    <>
      <LogoMark className="size-12" />
      <h1 className="mt-4 text-xl font-semibold">登录{SITE_NAME}</h1>
      <p className="mt-1 text-sm text-muted-foreground">仅限鼠群成员，使用 QQ 号登录</p>
      <div className="mt-6 w-full max-w-sm rounded-2xl border bg-card p-5 shadow-sm sm:p-6">
        <Tabs defaultValue={first}>
          <TabsList className="w-full">
            {methods.code && (
              <TabsTrigger value="code">
                <MessageSquareCode /> 口令
              </TabsTrigger>
            )}
            {methods.link && (
              <TabsTrigger value="link">
                <Link2 /> 链接
              </TabsTrigger>
            )}
            {methods.email && (
              <TabsTrigger value="email">
                <Mail /> QQ 邮箱
              </TabsTrigger>
            )}
          </TabsList>

          {/* Kept while another way is looked at: its code, and whom one was mailed to. */}
          <TabsContent value="code" keepMounted className="pt-4">
            <CodeLogin current={loaderData.code} refusal={loaderData.codeError} />
          </TabsContent>

          <TabsContent value="email" keepMounted className="pt-4">
            <EmailLogin />
          </TabsContent>

          <TabsContent value="link" className="pt-4">
            <ol className="flex flex-col gap-3 text-sm">
              <li className="flex items-center gap-3">
                <MessageCircle className="size-5 shrink-0 text-brand-strong" />
                <span>
                  私聊{BOT_NAME} 发送<span className="mx-1 font-medium">登录</span>
                </span>
              </li>
              <li className="flex items-center gap-3">
                <Smartphone className="size-5 shrink-0 text-brand-strong" />
                在手机 QQ 中打开收到的链接
              </li>
            </ol>
            <p className="mt-4 text-meta text-muted-foreground">链接 10 分钟内有效，仅可使用一次</p>
          </TabsContent>
        </Tabs>
      </div>
      <a
        href="https://mousebaoyan.cn/join"
        className="mt-4 py-2 text-meta text-muted-foreground hover:text-foreground"
      >
        加入鼠群
      </a>
      <AgentHint />
    </>
  );
}

// Where to go on, logged in: loaded whole, as every page shows something else then.
function goOn() {
  location.replace(nextPath(location.href));
}

type Code = { code: string; expires_at: number; hint: string };

// Shows this browser's code and asks whether a bot confirmed it. With no live code (first visit, or
// the last one expired) it gets one, unless that just failed.
function CodeLogin({ current, refusal }: { current: Code | null; refusal: string | null }) {
  const [code, setCode] = useState(current);
  const { busy, problem, send } = useSending();
  // Unknown while rendering on the server, so the countdown appears once mounted.
  const [now, setNow] = useState<number | null>(null);
  const message = problem ?? refusal;
  const missing = !code && !message && !busy;

  function getCode() {
    void send(
      () => answered(browserApi.auth.code.$post()),
      async (res) => setCode(await res.json()),
    );
  }

  const onMissing = useEffectEvent(getCode);
  useEffect(() => {
    if (missing) onMissing();
  }, [missing]);

  useEffect(() => {
    if (!code) return undefined;
    let ticks = 0;
    let asking = false;
    async function ask() {
      const res = await browserApi.auth.code.$get();
      if (res.status === 200 && (await res.json()).status === "confirmed") goOn();
      if (res.status === 410) setCode(null);
      // Banned: loaded again, the page says so.
      if (res.status === 403) location.reload();
    }
    const timer = setInterval(() => {
      setNow(Date.now());
      if (asking || ++ticks % 2 !== 0 || document.visibilityState !== "visible") return;
      // One at a time: that it was confirmed is said once only, and logs in whoever hears it.
      asking = true;
      void ask().finally(() => {
        asking = false;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [code]);

  if (!code && message) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-sm text-destructive">
          {message}
        </p>
        <Button variant="outline" disabled={busy} onClick={getCode}>
          重新获取
        </Button>
      </div>
    );
  }
  if (!code) {
    return (
      <p className="flex items-center gap-1.5 py-8 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" /> 正在获取口令
      </p>
    );
  }

  const left = now === null ? null : Math.max(0, code.expires_at - Math.floor(now / 1000));
  return (
    <>
      <p className="text-sm text-muted-foreground">{code.hint}</p>
      <div className="mt-2 rounded-xl bg-secondary py-4 text-center font-mono text-3xl font-semibold tracking-[0.2em]">
        {code.code}
      </div>
      <div className="mt-3 flex items-center justify-between text-meta text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <LoaderCircle className="size-3.5 animate-spin" /> 等待确认
        </span>
        {left !== null && (
          <span className="tabular-nums">
            {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
          </span>
        )}
      </div>
    </>
  );
}

// A code to the QQ mailbox, then logging in with it: two forms, so that Enter in the second doesn't
// send another code.
function EmailLogin() {
  const [qq, setQq] = useState("");
  // Whose mailbox the last code went to, where it stays good when another can't be sent.
  const [sentTo, setSentTo] = useState<number | null>(null);
  const [code, setCode] = useState("");
  const { busy, problem, send } = useSending();
  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const to = Number(qq);
          void send(
            () => answered(browserApi.auth.email.$post({ json: { qq: to } })),
            () => setSentTo(to),
          );
        }}
      >
        <Input
          name="qq"
          inputMode="numeric"
          autoComplete="username"
          placeholder="QQ 号"
          aria-label="QQ 号"
          value={qq}
          onChange={(e) => setQq(e.target.value)}
          required
        />
        <Button type="submit" variant="outline" className="shrink-0" disabled={busy}>
          {sentTo ? "重新发送" : "发送验证码"}
        </Button>
      </form>
      {sentTo && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void send(
              () => answered(browserApi.auth.email.verify.$post({ json: { qq: sentTo, code } })),
              goOn,
            );
          }}
        >
          <Input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6 位验证码"
            aria-label="验证码"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
          />
          <Button type="submit" className="w-full" disabled={busy}>
            登录
          </Button>
        </form>
      )}
      {problem && (
        <p role="alert" className="text-meta text-destructive">
          {problem}
        </p>
      )}
      <p className="text-meta text-muted-foreground">
        {sentTo
          ? `验证码已发送至 ${sentTo}@qq.com，10 分钟内有效`
          : "验证码会发到你的 QQ 邮箱，10 分钟内有效"}
      </p>
    </div>
  );
}
