import { useId } from "react";
import {
  BACKGROUND,
  type LotteryDraft,
  type PollDraft,
  type PositioningDraft,
} from "~/components/composer-content";
import { Plus, X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Select } from "~/components/ui/select";
import { fromWallClock, unixNow, wallClock } from "~/time";
import { levelName } from "../../server/platform/site.ts";

const MAX_SCHOOLS = 10;

const MAX_OPTIONS = 20;

// Where a custom time starts: three days on, on the hour.
function defaultDeadline() {
  return Math.ceil((unixNow() + 3 * 86_400) / 3600) * 3600;
}

type Deadline = { days: number | null; at: number | null };

// When a poll closes or a lottery is drawn: some days after posting, or a time of the author's in
// Beijing time, as every time on the forum is shown. Neither is never, where that is allowed.
function DeadlinePicker({
  deadline,
  verb,
  optional,
  onChange,
}: {
  deadline: Deadline;
  verb: "截止" | "开奖";
  optional: boolean;
  onChange: (deadline: Deadline) => void;
}) {
  const options = [
    ...(optional ? [{ value: "", label: "不限时间" }] : []),
    ...[1, 3, 7].map((d) => ({ value: String(d), label: `${d} 天后${verb}` })),
    { value: "at", label: `自定义${verb}时间` },
  ];
  return (
    <>
      <Select
        value={deadline.at === null ? String(deadline.days ?? "") : "at"}
        onValueChange={(v) =>
          onChange({
            days: v && v !== "at" ? Number(v) : null,
            at: v === "at" ? defaultDeadline() : null,
          })
        }
        options={options}
        aria-label={`${verb}时间`}
        className="w-40"
      />
      {deadline.at !== null && (
        <Input
          type="datetime-local"
          value={wallClock(deadline.at)}
          onChange={(e) => {
            if (e.target.value) onChange({ days: null, at: fromWallClock(e.target.value) });
          }}
          aria-label={`${verb}时间`}
          className="h-8 w-48"
        />
      )}
    </>
  );
}

// How the poll works, fixed once posted. Kept out of the scrolling part, which would clip the
// dropdowns, except on a phone, where the composer takes the whole screen and leaves them room.
export function PollSettings({
  poll,
  onChange,
}: {
  poll: PollDraft;
  onChange: (poll: PollDraft) => void;
}) {
  const id = useId();
  const most = [
    { value: "", label: "不限项数" },
    ...Array.from({ length: Math.max(poll.options.length - 2, 0) }, (_, i) => ({
      value: String(i + 2),
      label: `最多选 ${i + 2} 项`,
    })),
  ];
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t px-4 py-2.5 text-sm">
      <span className="flex items-center gap-2">
        <Checkbox
          id={`${id}-multiple`}
          checked={poll.multiple}
          onChange={(e) => onChange({ ...poll, multiple: e.target.checked })}
        />
        <label htmlFor={`${id}-multiple`}>多选</label>
      </span>
      {poll.multiple && (
        <Select
          value={String(poll.max_choices ?? "")}
          onValueChange={(v) => onChange({ ...poll, max_choices: v ? Number(v) : null })}
          options={most}
          aria-label="最多选几项"
          className="w-32"
        />
      )}
      <DeadlinePicker
        deadline={{ days: poll.days, at: poll.closes_at }}
        verb="截止"
        optional
        onChange={({ days, at }) => onChange({ ...poll, days, closes_at: at })}
      />
      <span className="flex items-center gap-2">
        <Checkbox
          id={`${id}-anonymous`}
          checked={poll.anonymous}
          onChange={(e) => onChange({ ...poll, anonymous: e.target.checked })}
        />
        <label htmlFor={`${id}-anonymous`}>匿名投票</label>
      </span>
      <span className="flex items-center gap-2">
        <Checkbox
          id={`${id}-results`}
          checked={poll.results === "always"}
          onChange={(e) => onChange({ ...poll, results: e.target.checked ? "always" : "voted" })}
        />
        <label htmlFor={`${id}-results`}>投票前可以查看结果</label>
      </span>
    </div>
  );
}

export function PollOptions({
  poll,
  onChange,
}: {
  poll: PollDraft;
  onChange: (poll: PollDraft) => void;
}) {
  return (
    <div className="flex shrink-0 flex-col items-start gap-2 border-t px-4 py-2.5">
      <ol className="flex w-full flex-col gap-1.5">
        {poll.options.map((option, i) => (
          // Options have nothing but their place to tell them apart.
          <li key={i} className="flex items-center gap-2">
            <Input
              value={option}
              onChange={(e) =>
                onChange({
                  ...poll,
                  options: poll.options.map((o, j) => (j === i ? e.target.value : o)),
                })
              }
              aria-label={`选项 ${i + 1}`}
              placeholder={`选项 ${i + 1}`}
              maxLength={50}
              className="h-8"
            />
            {poll.options.length > 2 && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除选项 ${i + 1}`}
                title="删除"
                onClick={() =>
                  onChange({ ...poll, options: poll.options.filter((_, j) => j !== i) })
                }
              >
                <X />
              </Button>
            )}
          </li>
        ))}
      </ol>
      {poll.options.length < MAX_OPTIONS && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => onChange({ ...poll, options: [...poll.options, ""] })}
        >
          <Plus /> 添加选项
        </Button>
      )}
    </div>
  );
}

// The background, a box each, and the schools; it all becomes the table the body opens with.
export function PositioningFields({
  positioning,
  onChange,
}: {
  positioning: PositioningDraft;
  onChange: (positioning: PositioningDraft) => void;
}) {
  const id = useId();
  // A field's note stands beside its name rather than in the box, where a phone would cut it off.
  const field = (f: (typeof BACKGROUND)[number]) => (
    <div key={f.key} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
      <label htmlFor={`${id}-${f.key}`} className="shrink-0 text-meta font-medium sm:w-36">
        {f.label}
        {"note" in f && (
          <span className="font-normal text-muted-foreground max-sm:ml-2 sm:block">{f.note}</span>
        )}
      </label>
      <Input
        id={`${id}-${f.key}`}
        value={positioning.fields[f.key] ?? ""}
        onChange={(e) =>
          onChange({ ...positioning, fields: { ...positioning.fields, [f.key]: e.target.value } })
        }
        placeholder={f.hint}
        maxLength={200}
        className="h-8"
      />
    </div>
  );
  return (
    <div className="flex shrink-0 flex-col gap-2 border-t px-4 py-2.5">
      <p className="text-meta text-muted-foreground">
        每项必填，如无请填「无」。每所目标院校会生成一行匿名投票，成员从「随便去」到「几乎不可能」中选择一项，无法判断时可选「不清楚」，不计入结果。
      </p>
      {BACKGROUND.slice(0, -1).map(field)}
      <div className="flex flex-col gap-1 sm:flex-row sm:gap-3">
        <span className="shrink-0 text-meta font-medium sm:w-36 sm:pt-1.5">目标院校</span>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
          <ol className="flex w-full flex-col gap-1.5">
            {positioning.schools.map((school, i) => (
              // Schools have nothing but their place to tell them apart while being typed.
              <li key={i} className="flex items-center gap-2">
                <Input
                  value={school}
                  onChange={(e) =>
                    onChange({
                      ...positioning,
                      schools: positioning.schools.map((s, j) => (j === i ? e.target.value : s)),
                    })
                  }
                  aria-label={`目标院校 ${i + 1}`}
                  placeholder="可以写到学院或方向，例如：浙江大学计算机学院"
                  maxLength={30}
                  className="h-8"
                />
                {positioning.schools.length > 1 && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`删除目标院校 ${i + 1}`}
                    title="删除"
                    onClick={() =>
                      onChange({
                        ...positioning,
                        schools: positioning.schools.filter((_, j) => j !== i),
                      })
                    }
                  >
                    <X />
                  </Button>
                )}
              </li>
            ))}
          </ol>
          {positioning.schools.length < MAX_SCHOOLS && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onChange({ ...positioning, schools: [...positioning.schools, ""] })}
            >
              <Plus /> 添加目标院校
            </Button>
          )}
        </div>
      </div>
      {field(BACKGROUND[BACKGROUND.length - 1])}
      <p className="text-meta text-muted-foreground">
        正文选填，可以补充方向偏好、夏令营情况等，也可以贴图。
      </p>
    </div>
  );
}

const MAX_PRIZES = 10;

const ENTRIES = [
  { value: "button", label: "直接参与" },
  { value: "reply", label: "回复参与" },
];

const MIN_LEVELS = [0, 1, 2, 3, 4, 5].map((l) => ({
  value: String(l),
  label: l === 0 ? "不限等级" : `${levelName(l)} 起`,
}));

// How the lottery works, fixed once posted; out of the scrolling part like a poll's.
export function LotterySettings({
  lottery,
  onChange,
}: {
  lottery: LotteryDraft;
  onChange: (lottery: LotteryDraft) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-4 py-2.5 text-sm">
      <Select
        value={lottery.entry}
        onValueChange={(v) => onChange({ ...lottery, entry: v === "reply" ? "reply" : "button" })}
        options={ENTRIES}
        aria-label="参与方式"
        className="w-32"
      />
      <Select
        value={String(lottery.min_level)}
        onValueChange={(v) => onChange({ ...lottery, min_level: Number(v) })}
        options={MIN_LEVELS}
        aria-label="参与等级要求"
        className="w-32"
      />
      <DeadlinePicker
        deadline={{ days: lottery.days, at: lottery.draws_at }}
        verb="开奖"
        optional={false}
        onChange={({ days, at }) => onChange({ ...lottery, days, draws_at: at })}
      />
    </div>
  );
}

// Drawn in this order: the first prize is filled first.
export function LotteryPrizes({
  lottery,
  onChange,
}: {
  lottery: LotteryDraft;
  onChange: (lottery: LotteryDraft) => void;
}) {
  const { prizes } = lottery;
  return (
    <div className="flex shrink-0 flex-col items-start gap-2 border-t px-4 py-2.5">
      <ol className="flex w-full flex-col gap-1.5">
        {prizes.map((prize, i) => (
          // Prizes have nothing but their place to tell them apart.
          <li key={i} className="flex items-center gap-2">
            <Input
              value={prize.name}
              onChange={(e) =>
                onChange({
                  ...lottery,
                  prizes: prizes.map((p, j) => (j === i ? { ...prize, name: e.target.value } : p)),
                })
              }
              aria-label={`奖项 ${i + 1}`}
              placeholder={i === 0 ? "奖品，例如「一等奖：机械键盘」" : `奖项 ${i + 1}`}
              maxLength={50}
              className="h-8"
            />
            <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
              抽
              <Input
                type="number"
                min={1}
                max={100}
                // Empty while being typed over, which the send button waits out.
                value={prize.winners || ""}
                onChange={(e) =>
                  onChange({
                    ...lottery,
                    prizes: prizes.map((p, j) =>
                      j === i ? { ...prize, winners: Math.trunc(Number(e.target.value)) } : p,
                    ),
                  })
                }
                aria-label={`奖项 ${i + 1} 抽几人`}
                className="h-8 w-16"
              />
              人
            </span>
            {prizes.length > 1 && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除奖项 ${i + 1}`}
                title="删除"
                onClick={() => onChange({ ...lottery, prizes: prizes.filter((_, j) => j !== i) })}
              >
                <X />
              </Button>
            )}
          </li>
        ))}
      </ol>
      {prizes.length < MAX_PRIZES && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => onChange({ ...lottery, prizes: [...prizes, { name: "", winners: 1 }] })}
        >
          <Plus /> 添加奖项
        </Button>
      )}
    </div>
  );
}
