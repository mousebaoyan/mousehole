// For AI assistants, which read a page as people do: the way in that was made for them, before they
// ask for a login (design §6.7).
export function AgentHint() {
  return (
    <p className="mt-4 text-meta text-muted-foreground">
      AI 助手请勿在此登录，应使用 MCP 或令牌，见
      <a href="/agent.md" className="text-link hover:underline">
        接入说明
      </a>
    </p>
  );
}
