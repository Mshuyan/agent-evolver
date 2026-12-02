import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  evolverEvolveDryRunRpc,
  evolverStatusRpc,
  evolverSyncRpc,
} from "../shared/contracts.ts";
import { evolverSettings, type EvolverSettingsValues } from "../shared/settings.ts";

const STATUS_QUERY_KEY = ["agent-evolver", "status"];

function formatTime(iso: string | null): string {
  if (!iso) return "从未";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString();
}

export function EvolverSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const toast = useToast();
  const settings = useSettings(evolverSettings);
  const queryClient = useQueryClient();
  const readStatus = useRpc(evolverStatusRpc);
  const invokeSync = useRpc(evolverSyncRpc);
  const invokeDryRun = useRpc(evolverEvolveDryRunRpc);

  const [draftCliPath, setDraftCliPath] = useState("");
  const [draftEvolverHome, setDraftEvolverHome] = useState("");
  const cliPathInputRef = useRef<SettingsInputHandle>(null);
  const evolverHomeInputRef = useRef<SettingsInputHandle>(null);

  const syncedCliPath = settings.status === "ready" ? settings.values.cliPath : "";
  const syncedEvolverHome = settings.status === "ready" ? settings.values.evolverHome : "";

  useEffect(() => {
    if (settings.status === "ready") {
      setDraftCliPath(syncedCliPath);
      cliPathInputRef.current?.replaceText(syncedCliPath);
    }
  }, [settings.status, syncedCliPath]);

  useEffect(() => {
    if (settings.status === "ready") {
      setDraftEvolverHome(syncedEvolverHome);
      evolverHomeInputRef.current?.replaceText(syncedEvolverHome);
    }
  }, [settings.status, syncedEvolverHome]);

  const statusQuery = useQuery({
    queryKey: STATUS_QUERY_KEY,
    queryFn: () => readStatus({}),
  });

  const refreshStatus = () => {
    void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
  };

  const syncMutation = useMutation({
    mutationFn: (vars: { force?: boolean }) => invokeSync(vars),
    onSuccess: (data) => {
      refreshStatus();
      if (data.ok) {
        toast.show(
          data.skipped
            ? `同步已跳过（${data.reason ?? "up-to-date"}）`
            : `同步完成：${data.version ?? "未知版本"} → ${data.syncedTargets.join(", ") || "无目标"}`,
          { variant: "success" },
        );
      } else {
        toast.error(data.error ?? "同步失败");
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "同步请求失败");
    },
  });

  const dryRunMutation = useMutation({
    mutationFn: () => invokeDryRun({}),
    onSuccess: (data) => {
      if (data.ok) {
        toast.show(`采集预览完成：${data.sessionsCollected} 个会话 / ${data.incidentsCreated} 条失误`, { variant: "success" });
      } else {
        toast.error(data.error ?? "采集预览失败");
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "采集预览请求失败");
    },
  });

  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;
  const gap = layout.compact ? 12 : 20;

  const styles = useMemo(
    () => ({
      root: { gap, paddingBottom: layout.compact ? 16 : 24 },
      refresh: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 4,
      },
    }),
    [gap, layout.compact],
  );

  if (settings.status === "loading") {
    return <Text style={{ color }}>正在读取 Agent 自我进化设置…</Text>;
  }

  if (settings.status !== "ready") {
    return (
      <View style={styles.root}>
        <Text style={{ color }}>暂时无法读取插件设置，原有配置会保留。</Text>
        <SettingsAction
          label="重新读取"
          actionLabel="重试"
          onPress={() => {
            void settings.reload();
          }}
        />
        {settings.status === "invalid" && (
          <SettingsAction
            label="恢复默认设置"
            hint="替换当前无法解析的设置文档"
            actionLabel="恢复默认"
            onPress={() => {
              void settings.reset();
            }}
          />
        )}
      </View>
    );
  }

  const values = settings.values;
  const disabled = settings.saving;
  const status = statusQuery.data;
  const cliMissing = status !== undefined && (!status.installed || status.cliPath === null);
  const cliPathDirty = draftCliPath.trim() !== values.cliPath;
  const evolverHomeDirty = draftEvolverHome.trim() !== values.evolverHome;
  const busy = syncMutation.isPending || dryRunMutation.isPending;

  const savePatch = (patch: Partial<EvolverSettingsValues>) => {
    void settings.save({ ...values, ...patch }, settings.revision);
  };

  const handleSaveCliPath = async () => {
    const ok = await settings.save({ ...values, cliPath: draftCliPath.trim() }, settings.revision);
    if (ok) {
      toast.show("CLI 路径已更新", { variant: "success" });
      refreshStatus();
    }
  };

  const handleSaveEvolverHome = async () => {
    const ok = await settings.save({ ...values, evolverHome: draftEvolverHome.trim() }, settings.revision);
    if (ok) {
      toast.show("数据目录已更新", { variant: "success" });
      refreshStatus();
    }
  };

  const syncResult = syncMutation.data;
  const dryRunResult = dryRunMutation.data;

  return (
    <View style={styles.root}>
      <Text style={{ color: muted }}>
        agent-evolver 独立核心的可选 Paseo 增强：状态监控、一键同步、失误登记与方法论检索工具。
      </Text>

      <SettingsSection
        title="状态概览"
        trailing={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新进化状态"
            onPress={refreshStatus}
            disabled={statusQuery.isFetching}
            style={styles.refresh}
          >
            <Text style={{ color: muted, fontSize: 12 }}>刷新</Text>
          </Pressable>
        }
      >
        <SettingsCard>
          {statusQuery.isPending ? (
            <SettingsRow label="正在读取进化状态…" hint="从守护进程读取 ~/.agent-evolver 数据" />
          ) : statusQuery.isError ? (
            <View>
              <SettingsRow
                label="进化状态读取失败"
                error={statusQuery.error instanceof Error ? statusQuery.error.message : "无法读取状态"}
              />
              <SettingsAction label="重新读取状态" actionLabel="重试" onPress={refreshStatus} />
            </View>
          ) : status ? (
            <View style={{ gap: 8 }}>
              {cliMissing && (
                <SettingsRow
                  label="未检测到可用的 agent-evolver 核心"
                  hint="请先在守护进程机器上安装并初始化 agent-evolver 独立核心，或在下方设置中指定存在的 CLI 路径；状态监控与同步功能依赖它。"
                  error={status.error}
                />
              )}
              <SettingsRow
                label="当前激活方法论版本"
                hint={status.packVersion ?? "尚未同步"}
              >
                <Text style={{ color: status.packVersion ? theme.colors.statusSuccess : muted }}>
                  {status.packVersion ?? "未知"}
                </Text>
              </SettingsRow>
              <SettingsRow label="默认进化域" hint={status.defaultScope} />
              <SettingsRow label="已注册项目数" hint={String(status.projectsCount)} />
              {status.projects.length > 0 && (
                <View style={{ gap: 4 }}>
                  {status.projects.map((project) => (
                    <SettingsRow
                      key={project.id}
                      label={project.name}
                      hint={
                        `${project.enabled ? "启用" : "停用"} · ${project.publishMode} · ` +
                        `${project.packVersion ?? "未初始化"} · ${project.principleCount} 条原则` +
                        (project.pendingReviewsCount > 0 ? ` · ${project.pendingReviewsCount} 个待应用审校` : "")
                      }
                    />
                  ))}
                </View>
              )}
              <SettingsRow
                label="上次同步时间"
                hint={`最近检查：${formatTime(status.lastCheckedAt)}`}
              >
                <Text style={{ color }}>{formatTime(status.lastSyncedAt)}</Text>
              </SettingsRow>
              <SettingsRow
                label="已部署目标"
                hint={status.deployedTargets.length > 0 ? status.deployedTargets.join(", ") : "暂无部署记录"}
              />
              <SettingsRow
                label="最新评分卡"
                hint={
                  status.latestScorecard
                    ? `${status.latestScorecard.date} · ${status.latestScorecard.totalIncidents} 条失误 · 回滚决策：${
                        status.latestScorecard.rollbackDecision.shouldRollback ? "建议回滚" : "无需回滚"
                      }（${status.latestScorecard.rollbackDecision.tier}）`
                    : "暂无评分卡（运行 evolve / eval 后生成）"
                }
              />
              <SettingsRow label="固化建议" hint={`${status.hardenSuggestionsCount} 条待处理确定性加固建议`} />
              {status.recentRetros.length > 0 && (
                <View style={{ gap: 4 }}>
                  <Text style={{ color: muted, fontSize: 12 }}>最近复盘</Text>
                  {status.recentRetros.map((retro) => (
                    <SettingsRow key={retro.date} label={retro.date} hint={retro.summary || "（无摘要）"} />
                  ))}
                </View>
              )}
              {status.error && !cliMissing && (
                <Text accessibilityRole="alert" style={{ color: theme.colors.statusWarning }}>
                  {status.error}
                </Text>
              )}
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="操作">
        <SettingsCard>
          <SettingsAction
            label="立即同步 (Sync Now)"
            hint="运行 agent-evolver sync，把最新方法论部署到本机启用目标"
            actionLabel="立即同步"
            onPress={() => syncMutation.mutate({})}
            disabled={busy}
          />
          <SettingsAction
            label="强制同步"
            hint="绕过幂等跳过与部署去重，强制重新部署"
            actionLabel="强制同步"
            onPress={() => syncMutation.mutate({ force: true })}
            disabled={busy}
          />
          <SettingsAction
            label="预览采集 (Collect Dry-Run)"
            hint="只运行 collect --dry-run 预览会话采集与摩擦统计，零 LLM 调用、零写入"
            actionLabel="预览采集"
            onPress={() => dryRunMutation.mutate()}
            disabled={busy}
          />
          {syncMutation.isPending && <SettingsRow label="正在同步…" hint="CLI 子进程执行中，请稍候" />}
          {syncResult && (
            <View style={{ gap: 4 }}>
              <SettingsRow
                label="同步结果"
                hint={
                  syncResult.ok
                    ? syncResult.skipped
                      ? `已跳过（${syncResult.reason ?? "up-to-date"}），当前版本 ${syncResult.version ?? "未知"}`
                      : `版本 ${syncResult.version ?? "未知"} → ${syncResult.syncedTargets.join(", ") || "无目标"}`
                    : "本地同步失败"
                }
                error={syncResult.error}
              />
              {syncResult.warnings.map((warning, index) => (
                <Text key={`warning-${index}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                  {warning}
                </Text>
              ))}
              {syncResult.hostReport && (
                <View style={{ gap: 4 }}>
                  <Text style={{ color: muted, fontSize: 12 }}>
                    在线主机推送：{syncResult.hostReport.onlineCount} 台在线 / {syncResult.hostReport.offlineCount} 台非在线
                    {syncResult.hostReport.supported ? "" : "（当前 SDK 不支持主机检测）"}
                  </Text>
                  {syncResult.hostReport.note && (
                    <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{syncResult.hostReport.note}</Text>
                  )}
                  {syncResult.hostReport.hosts.map((host) => (
                    <SettingsRow
                      key={`${host.serverId ?? host.label}-${host.status}`}
                      label={host.label}
                      hint={host.detail ?? `状态：${host.status}`}
                    >
                      <Text
                        style={{
                          color:
                            host.ok === false
                              ? theme.colors.statusDanger
                              : host.online
                                ? theme.colors.statusSuccess
                                : muted,
                          fontSize: 12,
                        }}
                      >
                        {host.dispatched ? (host.ok ? "已推送" : "推送失败") : host.online ? "在线" : host.status}
                      </Text>
                    </SettingsRow>
                  ))}
                </View>
              )}
            </View>
          )}
          {dryRunMutation.isPending && <SettingsRow label="正在预览采集…" hint="dry-run 不写入任何数据" />}
          {dryRunResult && (
            <SettingsRow
              label="采集预览结果"
              hint={
                dryRunResult.ok
                  ? `会话 ${dryRunResult.sessionsCollected} · Arc ${dryRunResult.arcsStitched} · 失误 ${dryRunResult.incidentsCreated}` +
                    (Object.keys(dryRunResult.bySource).length > 0
                      ? ` · 来源：${Object.entries(dryRunResult.bySource)
                          .map(([source, count]) => `${source} ${count}`)
                          .join(", ")}`
                      : "")
                  : "预览失败"
              }
              error={dryRunResult.error}
            />
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="插件设置">
        <SettingsCard>
          <SettingsSwitch
            label="注入 Agent 工具"
            hint="向顶层交互式会话注入 evolver_* 工具与三行调用指引（后台会话与子代理不注入）"
            value={values.injectTools}
            onValueChange={(injectTools) => savePatch({ injectTools })}
            disabled={disabled}
          />
          <SettingsSwitch
            label="推送在线主机"
            hint="同步后检测远端 Paseo 主机，仅向在线主机派发同步；离线主机如实报告，不中断"
            value={values.pushOnlineHosts}
            onValueChange={(pushOnlineHosts) => savePatch({ pushOnlineHosts })}
            disabled={disabled}
          />
          <SettingsInput
            ref={cliPathInputRef}
            label="CLI 路径"
            hint="可选；留空时按内置候选解析（插件同级 dist/cli.js 或 PATH 上的 agent-evolver）"
            initialValue={values.cliPath}
            onChangeText={setDraftCliPath}
            placeholder="/path/to/agent-evolver"
            disabled={disabled}
          />
          {cliPathDirty && (
            <SettingsAction
              label="保存 CLI 路径"
              hint={values.cliPath ? `当前生效：${values.cliPath}` : "当前按内置候选自动解析"}
              actionLabel="保存"
              onPress={() => {
                void handleSaveCliPath();
              }}
              disabled={disabled}
            />
          )}
          <SettingsInput
            ref={evolverHomeInputRef}
            label="数据目录"
            hint="可选覆盖 ~/.agent-evolver；留空走默认（也尊重 AGENT_EVOLVER_HOME 环境变量）"
            initialValue={values.evolverHome}
            onChangeText={setDraftEvolverHome}
            placeholder="~/.agent-evolver"
            disabled={disabled}
          />
          {evolverHomeDirty && (
            <SettingsAction
              label="保存数据目录"
              hint={values.evolverHome ? `当前生效：${values.evolverHome}` : "当前使用默认数据目录"}
              actionLabel="保存"
              onPress={() => {
                void handleSaveEvolverHome();
              }}
              disabled={disabled}
            />
          )}
          {settings.saveError && (
            <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
              设置保存失败：{settings.saveError}
            </Text>
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
