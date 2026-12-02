import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { evolverConfigGetRpc, evolverStatusRpc } from "../shared/contracts.ts";
import { message, queryRoot } from "./sections/common.tsx";
import { CoreSettings } from "./sections/core-settings.tsx";
import { Overview } from "./sections/overview.tsx";
import { PluginSettings } from "./sections/plugin-settings.tsx";
import { Projects } from "./sections/projects.tsx";
import { ScheduleLogs } from "./sections/schedule-logs.tsx";

const tabs = [
  { id: "overview", title: "概览与操作" },
  { id: "projects", title: "项目进化" },
  { id: "schedule", title: "定时与日志" },
  { id: "config", title: "核心配置" },
  { id: "plugin", title: "插件设置" },
] as const;

export function EvolverSettingsScreen(props: PluginSurfaceProps) {
  return <ControlPlane key={props.host.id} {...props} />;
}

function ControlPlane({ theme, host, layout }: PluginSurfaceProps) {
  const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("overview");
  const readStatus = useRpc(evolverStatusRpc);
  const readConfig = useRpc(evolverConfigGetRpc);
  const key = queryRoot(host.id);
  const status = useQuery({ queryKey: [...key, "status"], queryFn: () => readStatus({}) });
  const config = useQuery({
    queryKey: [...key, "config"], queryFn: () => readConfig({}), enabled: tab === "config" || tab === "projects",
  });
  const cliReady = Boolean(status.data?.cliPath);
  const gap = layout.compact ? 12 : 20;
  const colors = theme.colors;

  return <View style={{ gap, paddingBottom: gap }}>
    <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, padding: 4, borderRadius: 12, backgroundColor: colors.surface0 }}>
      {tabs.map(({ id, title }) => {
        const active = tab === id;
        return <Pressable key={id} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => setTab(id)}
          style={({ pressed }) => ({
            paddingHorizontal: layout.compact ? 9 : 14, paddingVertical: 9, borderRadius: 9, minHeight: 40, justifyContent: "center",
            borderWidth: 1, borderColor: active ? colors.foreground : colors.border,
            backgroundColor: active || pressed ? colors.surface1 : colors.surface0,
          })}>
          <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "600" : "400" }}>{title}</Text>
        </Pressable>;
      })}
    </View>
    <View style={{ display: tab === "overview" ? "flex" : "none", gap }} accessibilityElementsHidden={tab !== "overview"}>
      <Overview host={host.id} active={tab === "overview"} theme={theme} status={status.data} loading={status.isFetching}
        error={status.error ? message(status.error) : undefined}
        refresh={() => { void status.refetch(); }} openPlugin={() => setTab("plugin")} />
    </View>
    {tab === "projects" && <Projects host={host.id} theme={theme} cliReady={cliReady}
      defaultScope={status.data?.defaultScope} workspaces={config.data?.workspaces ?? []} />}
    {tab === "schedule" && <ScheduleLogs host={host.id} theme={theme} cliReady={cliReady} />}
    {tab === "config" && <CoreSettings host={host.id} data={config.data?.config ?? null}
      providerCatalog={config.data?.providerCatalog}
      error={config.data?.error ?? (config.error ? message(config.error) : null)}
      loading={config.isFetching} refresh={() => { void config.refetch(); }} />}
    {tab === "plugin" && <PluginSettings host={host.id} status={status.data} />}
  </View>;
}
