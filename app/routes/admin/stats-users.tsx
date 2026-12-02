import { useId } from "react";
import { Link, useNavigate } from "react-router";
import { cn } from "~/cn";
import { Section } from "~/components/form-parts";
import { ArrowDown } from "~/components/icons";
import { Checkbox } from "~/components/ui/checkbox";
import { UserAvatar } from "~/components/user-avatar";
import { BOT_NAME, levelName } from "../../../server/platform/site.ts";
import { type Data, number, useHref } from "./stats-parts.tsx";

// The active users' columns, each sorted by from the most; posts by default.
export const USER_COLUMNS = [
  { sort: "days", label: "访问天数" },
  { sort: "posts", label: "帖子 / 回复" },
  { sort: "accepted", label: "被采纳" },
  { sort: "likes", label: "获赞" },
  { sort: "votes", label: "投票" },
  { sort: "boosts", label: "短评" },
] as const;

const ROLE_NAMES: Partial<Record<string, string>> = { moderator: "版主", admin: "管理员" };

// The name column stays put while the figures scroll sideways under it; on phones a line marks
// its edge.
const pinned = "sticky left-0 z-10 bg-card max-sm:shadow-[inset_-1px_0_var(--border)]";

// Who did the most on the forum itself, sorted by the column chosen.
export function ActiveUsers({ users, sort, staff }: Extract<Data, { tab: "users" }>) {
  const href = useHref();
  const navigate = useNavigate();
  const staffId = useId();
  return (
    <Section
      title="活跃用户"
      description={`这段时间在论坛上最活跃的 30 位成员，只统计本人在网页上的操作，不含群里收录、${BOT_NAME} 代发、Agent 和匿名的内容`}
    >
      <label htmlFor={staffId} className="inline-flex items-center gap-2 text-sm">
        <Checkbox
          id={staffId}
          checked={!staff}
          onChange={() =>
            navigate(href({ staff: staff ? "false" : "" }), { preventScrollReset: true })
          }
        />
        不含版主和管理员
      </label>
      {users.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">这段时间暂无记录</p>
      ) : (
        <div className="-mx-5 mt-3 overflow-x-auto overscroll-x-contain">
          <table className="w-full text-sm whitespace-nowrap tabular-nums">
            <thead className="text-left text-meta text-muted-foreground">
              <tr>
                <th className={cn(pinned, "py-2 pr-2 pl-5 font-medium")}>成员</th>
                {USER_COLUMNS.map((c) => (
                  <th
                    key={c.sort}
                    aria-sort={c.sort === sort ? "descending" : undefined}
                    className="px-2 py-2 text-right font-medium last:pr-5 sm:px-3"
                  >
                    <Link
                      to={href({ sort: c.sort === "posts" ? "" : c.sort })}
                      preventScrollReset
                      className={cn(
                        "inline-flex items-center gap-0.5 hover:text-foreground",
                        c.sort === sort && "text-foreground",
                      )}
                    >
                      {c.label}
                      {c.sort === sort && <ArrowDown aria-label="从多到少" className="size-3.5" />}
                    </Link>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y border-t">
              {users.map((u, i) => {
                const role = ROLE_NAMES[u.user.role];
                return (
                  <tr key={u.user.id}>
                    <td className={cn(pinned, "py-2 pr-2 pl-5")}>
                      <Link
                        to={`/u/${u.user.id}`}
                        className="flex w-36 items-center gap-2 sm:w-auto sm:min-w-48"
                      >
                        <span className="w-4 shrink-0 text-right text-meta text-muted-foreground">
                          {i + 1}
                        </span>
                        <UserAvatar user={u.user} className="size-8 shrink-0" />
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{u.user.display_name}</span>
                          <span
                            className={cn(
                              "text-meta",
                              role ? "text-primary" : "text-muted-foreground",
                            )}
                          >
                            {role ?? levelName(u.user.level)}
                          </span>
                        </span>
                      </Link>
                    </td>
                    {USER_COLUMNS.map((c) => (
                      <td
                        key={c.sort}
                        className={cn(
                          "px-2 py-2 text-right last:pr-5 sm:px-3",
                          c.sort === sort && "font-semibold",
                        )}
                      >
                        {c.sort === "posts"
                          ? `${number(u.threads)} / ${number(u.replies)}`
                          : number(u[c.sort])}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
