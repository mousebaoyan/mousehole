import { useEffect, useRef, useState } from "react";
import { browserApi } from "~/browser-api";
import { Button } from "~/components/ui/button";
import { Radio } from "~/components/ui/checkbox";
import { Dialog } from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { answered, useSending } from "~/requests";

const REASONS = ["垃圾广告", "人身攻击", "违法违规", "其他"];

// What a report is about: a floor, or a boost under one.
export type ReportTarget = { postId: number; label: string } | { boostId: number; label: string };

// A native <dialog> for reporting to the moderators, open while it is mounted; after sending it
// says so, or why not.
export function ReportDialog({ target, onClose }: { target: ReportTarget; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const [reported, setReported] = useState(false);
  const { busy, problem, send } = useSending();
  function report(form: FormData) {
    const reason = [form.get("reason"), form.get("note")]
      .flatMap((v) => (typeof v === "string" && v.trim() ? [v.trim()] : []))
      .join("：");
    const json = { reason };
    void send(
      () =>
        answered(
          "postId" in target
            ? browserApi.posts[":id"].report.$post({ param: { id: String(target.postId) }, json })
            : browserApi.boosts[":id"].report.$post({
                param: { id: String(target.boostId) },
                json,
              }),
        ),
      () => setReported(true),
    );
  }
  return (
    <Dialog ref={ref} onClose={onClose}>
      <h2 className="font-semibold">举报{target.label}</h2>
      {reported ? (
        <form method="dialog">
          <output className="mt-4 block text-sm">举报已提交，版主会尽快处理</output>
          <div className="mt-4 flex justify-end">
            <Button type="submit">确定</Button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            report(new FormData(e.currentTarget));
          }}
        >
          <fieldset className="mt-4 grid grid-cols-2 gap-2">
            <legend className="sr-only">原因</legend>
            {REASONS.map((reason) => (
              <label
                key={reason}
                className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm has-checked:border-brand has-checked:bg-brand/10"
              >
                <Radio name="reason" value={reason} required className="checked:border-brand" />
                {reason}
              </label>
            ))}
          </fieldset>
          <Textarea
            name="note"
            aria-label="补充说明"
            placeholder="补充说明（选填）"
            maxLength={150}
            className="mt-3 min-h-20"
          />
          {problem && (
            <p role="alert" className="mt-2 text-meta text-destructive">
              {problem}
            </p>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={(e) => e.currentTarget.closest("dialog")?.close()}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              提交
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
