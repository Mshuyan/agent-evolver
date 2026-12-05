import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, Modal, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { compareReportIds, evolverReportsRpc, reportOutcomeSchema, type ReportMetadata, type ReportOutcome } from "../../shared/reports.ts";
import { evolverEvolveRpc } from "../../shared/contracts.ts";
import type { EvolverSettingsValues } from "../../shared/settings.ts";
import { REPORTS_MIN_CORE, supportsReports } from "../../shared/version.ts";
import { reportHostHint } from "../report-navigation.ts";
import { ActionButton, ActionRow, FieldRow, formatTime, message, Pill, queryRoot, Result, SelectRow, useAction, type Theme } from "./common.tsx";

const outcomeLabels: Record<ReportOutcome, string> = {
  published: "已发布", review_pending: "待审批", no_change: "无变化", failed: "失败", rolled_back: "已回滚",
};
const outcomeTone = { published: "success", review_pending: "warning", no_change: "muted", failed: "danger", rolled_back: "warning" } as const;
type Policy = EvolverSettingsValues["reportNotify"];
type ReportFilter = ReportOutcome | "all";
const policies: Array<{ value: Policy; label: string }> = [
  { value: "important", label: "仅重要结果" },
  { value: "all", label: "每次" }, { value: "off", label: "不通知" },
];

function useReports(host: string, enabled: boolean, limit?: number) {
  const rpc = useRpc(evolverReportsRpc);
  return useQuery({
    queryKey: [...queryRoot(host), "reports", limit], enabled,
    queryFn: async () => {
      const result = await rpc({ action: "list", ...(limit === undefined ? {} : { limit }) });
      if (!result.ok) throw new Error(result.error);
      if (result.action !== "list") throw new Error("未能读取进化报告列表");
      return result;
    },
  });
}

function ReportRow({ item, lastSeen, theme, latest, open }: {
  item: ReportMetadata; lastSeen?: string | null; theme: Theme; latest?: boolean; open(): void;
}) {
  const isNew = latest && (!lastSeen || compareReportIds(item.id, lastSeen) > 0);
  return <FieldRow theme={theme} label={item.headline}
    hint={[formatTime(item.createdAt), item.autoHandling, item.needsAction].filter(Boolean).join(" · ")}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
      {isNew && <Pill label="新" tone="warning" theme={theme} />}
      {!latest && <Pill label={outcomeLabels[item.outcome]} tone={outcomeTone[item.outcome]} theme={theme} />}
      <ActionButton label="查看" size="sm" theme={theme} onPress={open} />
    </View>
  </FieldRow>;
}

function ReportsUnavailable() {
  return <SettingsRow label="当前核心不支持进化报告" hint={"进化报告适用于核心 " + REPORTS_MIN_CORE + " 或更新版本。"} />;
}

export function LatestReport({ title, host, active, coreVersion, theme, open }: {
  title: string; host: string; active: boolean; coreVersion?: string | null; theme: Theme; open(id: string): void;
}) {
  const supported = supportsReports(coreVersion);
  const list = useReports(host, active && supported, 1);
  const item = list.data?.reports[0];
  return <SettingsSection title={title}>
    <SettingsCard>
      {!supported ? <ReportsUnavailable /> : list.error ? <SettingsRow label="无法读取进化报告" error={message(list.error)} />
        : item ? <ReportRow item={item} lastSeen={list.data?.lastSeenReportId} latest theme={theme} open={() => open(item.id)} />
        : <SettingsRow label={list.isFetching ? "读取中…" : "最近 30 天还没有进化报告"} />}
    </SettingsCard>
  </SettingsSection>;
}

export function ReportsSection({ host, theme, coreVersion, policy, disabled, save, open }: {
  host: string; theme: Theme; coreVersion?: string | null; policy?: Policy; disabled: boolean; save(policy: Policy): void; open(id: string): void;
}) {
  const [filter, setFilter] = useState<ReportFilter>("all");
  const supported = supportsReports(coreVersion);
  const list = useReports(host, supported);
  const items = list.data?.reports.filter(({ outcome }) => filter === "all" || filter === outcome) ?? [];
  return <SettingsSection title="进化报告">
    <SettingsCard>
      <SelectRow label="新报告通知" hint="仅重要结果指发布、待审批、失败或回滚" value={policy ?? "important"} options={policies}
        disabled={!supported || disabled || policy === undefined} onValueChange={save} theme={theme} />
      {supported && <SelectRow<ReportFilter> label="结果" value={filter} options={[{ value: "all", label: "全部" },
        ...reportOutcomeSchema.options.map((value) => ({ value, label: outcomeLabels[value] }))]} onValueChange={setFilter} theme={theme} />}
      {!supported ? <ReportsUnavailable /> : list.error ? <SettingsRow label="无法读取进化报告" error={message(list.error)} />
        : !items.length ? <SettingsRow label={list.isFetching ? "读取中…" : "没有符合条件的报告"} />
        : items.map((item) => <ReportRow key={item.id} item={item} theme={theme} open={() => open(item.id)} />)}
    </SettingsCard>
  </SettingsSection>;
}

export function ReportModal({ host, id, sourceHost, currentHostname, canRetry, close, theme }: {
  host: string; id: string; sourceHost?: string; currentHostname?: string; canRetry?: boolean; close(): void; theme: Theme;
}) {
  const rpc = useRpc(evolverReportsRpc);
  const evolveRpc = useRpc(evolverEvolveRpc);
  const cache = useQueryClient();
  const evolveKey = [...queryRoot(host), "evolution"];
  const showRetry = Boolean(canRetry);
  const evolution = useQuery({
    queryKey: evolveKey,
    queryFn: () => evolveRpc({ operation: "status" }),
    enabled: showRetry,
  });
  const retryEvolve = useAction(evolveRpc, {
    after: (result) => {
      if (result.runId) cache.setQueryData(evolveKey, result);
      void evolution.refetch();
      if (result.pending === false) {
        void cache.invalidateQueries({ queryKey: [...queryRoot(host), "reports"] });
      }
    },
  });
  const { mutate, data, error, isPending } = useMutation({
    mutationFn: async (reportId: string) => {
      const result = await rpc({ action: "read", id: reportId });
      if (!result.ok) throw new Error(result.error);
      if (result.action !== "read") throw new Error("未能读取进化报告");
      return result;
    },
    onSuccess: () => { void cache.invalidateQueries({ queryKey: [...queryRoot(host), "reports"] }); },
  });
  useEffect(() => { mutate(id); }, [id, mutate]);
  const hostHint = error ? reportHostHint(message(error), sourceHost, currentHostname) : undefined;
  const run = evolution.data;
  const retrying = retryEvolve.isPending || run?.pending === true;
  const retryMode = data?.report.mode;
  return <Modal title="进化报告" open onOpenChange={(open) => { if (!open) close(); }}>
    <Modal.Content>
      <SettingsCard>
        {data ? <View style={{ padding: 16 }}><Markdown>{data.markdown}</Markdown></View>
          : <SettingsRow label={error ? "无法打开报告" : "读取中…"} hint={hostHint} error={error && !hostHint ? message(error) : undefined} />}
        {error && !hostHint && <ActionRow label="可选操作" actionLabel="重新加载" disabled={isPending} onPress={() => mutate(id)} theme={theme} />}
        {data?.report.outcome === "failed" && showRetry && retryMode && <>
          <ActionRow label="主动重跑"
            hint={retryMode === "weekly" ? "排查问题后可立即重跑周度进化，也可等待下次定时任务自动执行" : "排查问题后可立即重跑日常进化，也可等待下次定时任务自动执行"}
            actionLabel={retrying ? "进化中…" : retryMode === "weekly" ? "重跑周度进化" : "重跑日常进化"}
            disabled={retrying}
            onPress={() => retryEvolve.mutate({ mode: retryMode, scope: data.report.scope, background: true })}
            theme={theme} />
          {run?.runId && <Result label={run.pending ? "正在后台进化…" : run.ok ? "重跑完成" : "重跑未全部完成"} hint={run.summary} error={run.error} />}
        </>}
      </SettingsCard>
    </Modal.Content>
  </Modal>;
}
