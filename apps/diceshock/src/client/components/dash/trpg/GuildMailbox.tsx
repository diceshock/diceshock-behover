import { useState } from "react";
import {
  useReplyTrpgMailMutation,
  useTrpgMailboxAdminQuery,
} from "@/client/graphql/__generated__/trpg";
import { ErrorMessage, Field } from "./common";
import { ManagementNav } from "./ManagementNav";

const KIND_LABELS: Record<string, string> = {
  suggestion: "建议",
  wish: "许愿",
  report: "举报",
};

export function GuildMailbox() {
  const [kind, setKind] = useState<"" | "suggestion" | "wish" | "report">(""),
    [offset, setOffset] = useState(0),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const query = useTrpgMailboxAdminQuery({
    variables: { offset, kind: kind || null },
    fetchPolicy: "network-only",
  });
  const [reply] = useReplyTrpgMailMutation();
  async function run(task: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await task();
      await query.refetch();
      setMessage("回复已保存，提问者可在小程序公会信箱查看");
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex-1 overflow-auto">
      <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-6">
        <ManagementNav />
        <h1 className="text-2xl font-bold">公会信箱</h1>
        <p className="text-sm opacity-70">来信仅工作人员和本人可见。</p>
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["", "全部"],
              ["suggestion", "建议"],
              ["wish", "许愿"],
              ["report", "举报"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`btn btn-sm ${kind === value ? "btn-primary" : ""}`}
              onClick={() => {
                setKind(value);
                setOffset(0);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <ErrorMessage error={error || query.error?.message} />
        {message && (
          <p role="status" className="alert alert-success">
            {message}
          </p>
        )}
        {query.loading && <p>正在加载…</p>}
        {query.data && (
          <section className="space-y-3">
            <h2 className="text-xl font-bold">公会信箱</h2>
            {query.data.trpgMail.length === 0 && <p>暂无来信</p>}
            {query.data.trpgMail.map((m) => (
              <form
                key={m.id + String(m.reply)}
                className="card border border-base-300 p-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void run(() =>
                    reply({
                      variables: { id: m.id, reply: String(f.get("reply")) },
                    }),
                  );
                }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-bold">
                    {KIND_LABELS[m.kind] ?? "建议"} · {m.nickname}
                  </h3>
                  <span
                    className={`badge badge-sm ${m.reply ? "badge-success" : "badge-warning"}`}
                  >
                    {m.reply ? "已回复" : "待回复"}
                  </span>
                </div>
                <p className="whitespace-pre-wrap py-3">{m.message}</p>
                <Field label="回复给提问者">
                  <textarea
                    className="textarea w-full"
                    name="reply"
                    required
                    maxLength={2000}
                    defaultValue={m.reply || ""}
                  />
                </Field>
                <button className="btn" disabled={busy}>
                  {m.reply ? "更新回复" : "回复客人"}
                </button>
              </form>
            ))}
            <div className="flex gap-3">
              <button
                className="btn"
                disabled={offset === 0 || busy}
                onClick={() => setOffset(Math.max(0, offset - 30))}
              >
                上一页
              </button>
              <button
                className="btn"
                disabled={query.data.trpgMail.length < 30 || busy}
                onClick={() => setOffset(offset + 30)}
              >
                下一页
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
