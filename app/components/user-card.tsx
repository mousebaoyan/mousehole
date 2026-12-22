import { lazy, Suspense, use, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { cn } from "~/cn";
import { Award, UserCheck, UserPlus } from "~/components/icons";
import { useDismiss } from "~/components/disclosure";
import { Button, buttonVariants } from "~/components/ui/button";
import { UserAvatar } from "~/components/user-avatar";
import { BadgeChip } from "~/components/badge-chip";
import { UserBadges } from "~/components/user-badges";
import { StatusLine } from "~/components/user-status";
import { useMe } from "~/forum";
import type { Writer } from "~/api-types";
import { browserApi } from "~/browser-api";
import { answered, useSavedValue } from "~/requests";

// Loaded when a card with a background first opens: most pages never open one.
const Backdrop = lazy(() => import("./backdrop.tsx").then((m) => ({ default: m.Backdrop })));

type Relatable = {
  id: number;
  followed?: boolean;
  endorsed?: boolean;
  stats: { followers: number; following: number; endorsements: number };
};

// Following someone and 认可 (design §8.7); the counts follow the reader's own changes at once.
export function useRelations(user: Relatable) {
  const me = useMe();
  const navigate = useNavigate();
  const was = { followed: user.followed ?? false, endorsed: user.endorsed ?? false };
  const param = { user: String(user.id) };
  const { follow, endorsement } = browserApi.users[":user"];
  const followed = useSavedValue(was.followed, (on) =>
    answered(on ? follow.$put({ param }) : follow.$delete({ param })),
  );
  const endorsed = useSavedValue(was.endorsed, (on) =>
    answered(on ? endorsement.$put({ param }) : endorsement.$delete({ param })),
  );
  return {
    self: me?.id === user.id,
    followed: followed.value,
    endorsed: endorsed.value,
    followers: user.stats.followers + Number(followed.value) - Number(was.followed),
    following: user.stats.following,
    endorsements: user.stats.endorsements + Number(endorsed.value) - Number(was.endorsed),
    follow: () => {
      if (me) followed.save(!followed.value);
      else void navigate("/login");
    },
    endorse: () => {
      if (me) endorsed.save(!endorsed.value);
      else void navigate("/login");
    },
  };
}

export type Relations = ReturnType<typeof useRelations>;

// Not on one's own card or page.
export function RelationButtons({
  relations,
  className,
}: {
  relations: Relations;
  className?: string;
}) {
  if (relations.self) return null;
  return (
    <div className={cn("flex gap-2", className)}>
      <Button
        variant={relations.followed ? "outline" : "default"}
        aria-pressed={relations.followed}
        onClick={relations.follow}
        className="flex-1"
      >
        {relations.followed ? <UserCheck /> : <UserPlus />}
        {relations.followed ? "已关注" : "关注"}
      </Button>
      <Button
        variant="outline"
        aria-pressed={relations.endorsed}
        onClick={relations.endorse}
        title="认可 TA 的帮助"
        className="flex-1"
      >
        <Award className={cn(relations.endorsed && "text-brand")} />
        {relations.endorsed ? "已认可" : "认可"}
      </Button>
    </div>
  );
}

// Wraps a person's avatar or name so that it opens their profile card, fetched when it opens; see
// design §9. `align` is the edge of the trigger the card lines up with. Someone anonymous has no
// card to open.
export function UserCard(props: {
  user: Writer | { id: number; display_name: string };
  align?: "start" | "end";
  className?: string;
  children: ReactNode;
}) {
  const { user, className, children } = props;
  if ("anonymous" in user) return <span className={className}>{children}</span>;
  return <PersonCard {...props} user={user} />;
}

function PersonCard({
  user,
  align = "start",
  className,
  children,
}: {
  user: { id: number; display_name: string };
  align?: "start" | "end";
  className?: string;
  children: ReactNode;
}) {
  // Loaded anew each time it opens, as following them from it changes what it says.
  const [card, setCard] = useState<Card | null>(null);
  const root = useRef<HTMLSpanElement>(null);
  useDismiss(card !== null, () => setCard(null), root);

  return (
    <span ref={root} className="relative min-w-0">
      <button
        type="button"
        aria-expanded={card !== null}
        aria-label={`${user.display_name} 的资料卡`}
        onClick={() => setCard(card ? null : loadCard(user.id))}
        className={cn("cursor-pointer", className)}
      >
        {children}
      </button>
      {card && (
        <CardPanel
          card={card}
          className={cn("absolute top-full mt-2", align === "start" ? "left-0" : "right-0")}
        />
      )}
    </span>
  );
}

// What a card shows, or why it couldn't be loaded: asked for as the card is opened.
export async function loadCard(id: number) {
  const res = await browserApi.users[":user"].$get({ param: { user: String(id) } });
  if (res.ok) return { profile: await res.json() };
  return { problem: (await res.json()).error.message };
}

export type Card = ReturnType<typeof loadCard>;

// The card itself, placed by the caller.
export function CardPanel({ card, className }: { card: Card; className?: string }) {
  return (
    <div
      className={cn(
        "z-50 w-72 rounded-2xl border bg-popover p-4 text-left text-sm text-popover-foreground shadow-lg animate-in fade-in zoom-in-95",
        className,
      )}
    >
      <Suspense
        fallback={
          <p className="py-6 text-center text-meta animate-pulse text-muted-foreground">加载中…</p>
        }
      >
        <CardBody card={card} />
      </Suspense>
    </div>
  );
}

type Profile = NonNullable<Awaited<Card>["profile"]>;
export type FullProfile = Extract<Profile, { members_only: false }>;

function CardBody({ card }: { card: Card }) {
  const { profile, problem } = use(card);
  if (!profile)
    return <p className="py-6 text-center text-meta text-muted-foreground">{problem}</p>;
  if (!profile.members_only) return <FullCard profile={profile} />;
  return (
    <>
      <div className="flex items-center gap-3">
        <UserAvatar user={profile} className="size-14 text-xl" frame />
        <p className="min-w-0 truncate font-semibold">{profile.display_name}</p>
      </div>
      <p className="mt-3 text-meta text-muted-foreground">TA 的资料和发言仅成员可见</p>
    </>
  );
}

// Also the settings' preview of one's own card (design §8.16).
export function FullCard({ profile }: { profile: FullProfile }) {
  const relations = useRelations(profile);
  const numbers = [
    { label: "帖子", value: profile.stats.threads },
    { label: "回复", value: profile.stats.posts },
    { label: "获赞", value: profile.stats.likes },
    { label: "认可", value: relations.endorsements },
  ];
  return (
    <div
      className={cn(
        "relative isolate",
        profile.theme && `theme-${profile.theme}`,
        profile.background && "on-backdrop [--halo:var(--popover)]",
      )}
    >
      {/* Under the whole card, out to its edges. */}
      {profile.background && (
        <Suspense>
          <Backdrop
            background={profile.background}
            place="card"
            opacity={profile.background_opacity}
            className="-inset-4 -z-10 rounded-2xl"
          />
        </Suspense>
      )}
      <div className="flex items-center gap-3">
        <UserAvatar
          user={profile}
          className={cn("size-14 text-xl", profile.background && "ring-3 ring-popover")}
          frame
        />
        <div className="min-w-0 self-end">
          <p className="truncate font-semibold">{profile.display_name}</p>
          <div className="mt-1 flex flex-wrap gap-1">
            <UserBadges user={profile} />
          </div>
        </div>
      </div>
      {profile.user_status && <StatusLine status={profile.user_status} className="mt-3" />}
      {profile.bio && <p className="mt-3 line-clamp-3 text-meta">{profile.bio}</p>}
      {profile.badges.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1">
          {profile.badges.map((b) => (
            <BadgeChip key={b.id} badge={b} />
          ))}
        </div>
      )}
      <dl className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-meta">
        {numbers.map((n) => (
          <div key={n.label} className="flex items-baseline gap-1">
            <dd className="font-semibold tabular-nums">{n.value}</dd>
            <dt className="text-muted-foreground">{n.label}</dt>
          </div>
        ))}
      </dl>
      <RelationButtons relations={relations} className="mt-4" />
      <Link
        to={`/u/${profile.id}`}
        className={buttonVariants({ variant: "ghost", className: "mt-2 w-full" })}
      >
        查看主页
      </Link>
    </div>
  );
}
