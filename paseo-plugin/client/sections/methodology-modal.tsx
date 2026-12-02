import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { EvolverInspectResult } from "../../shared/contracts.ts";
import { type Theme } from "./common.tsx";

const tabs = [
  { id: "principles", label: "规则原则" },
  { id: "skills", label: "技能手册" },
  { id: "candidates", label: "候选与加固" },
  { id: "history", label: "更新与复盘" },
] as const;

function Document({ label, hint, markdown, theme }: {
  label: string; hint?: string; markdown: string | null; theme: Theme;
}) {
  const [open, setOpen] = useState(false);
  if (markdown === null) return <SettingsRow label={label} hint={hint ?? "此文档暂无可读取的内容。"} />;
  return <View>
    <SettingsAction label={label} hint={hint} actionLabel={open ? "收起全文" : "查看全文"} onPress={() => setOpen(!open)} />
    {open && <Text selectable style={{
      color: theme.colors.foreground, backgroundColor: theme.colors.surface0, fontSize: 14, lineHeight: 22,
      paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8,
    }}>{markdown || "此文档为空。"}</Text>}
  </View>;
}

export function MethodologyModal({ data, loading, error, theme, onClose, refresh }: {
  data?: EvolverInspectResult; loading: boolean; error?: string | null; theme: Theme; onClose(): void; refresh(): void;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("principles");
  const colors = theme.colors;
  return <Modal title="方法论与演进内容" open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Modal.Content>
      <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {tabs.map(({ id, label }) => <Pressable key={id} accessibilityRole="tab"
          accessibilityState={{ selected: id === tab }} onPress={() => setTab(id)}
          style={({ pressed }) => ({
            minHeight: 40, justifyContent: "center", paddingHorizontal: 10, borderRadius: 8,
            backgroundColor: id === tab || pressed ? colors.surface1 : colors.surface0,
            borderColor: id === tab ? colors.foreground : colors.border, borderWidth: 1,
          })}>
          <Text style={{ color: id === tab ? colors.foreground : colors.foregroundMuted, fontWeight: id === tab ? "600" : "400" }}>{label}</Text>
        </Pressable>)}
      </View>
      {(!data?.ok || error) && <SettingsCard>
        <SettingsRow label={loading ? "正在读取方法论…" : "暂时无法读取方法论"} error={error ?? data?.error} />
        <SettingsAction label="重新读取当前守护进程中的内容" actionLabel="重试" disabled={loading} onPress={refresh} />
      </SettingsCard>}
      {data?.ok && <>
        <SettingsRow label="当前方法论版本" hint={data.version ?? "尚未同步方法论包"} />
        {tab === "principles" && <SettingsSection title="核心原则">
          <SettingsCard>
            {(data.manifest?.principles ?? []).map((principle) =>
              <SettingsRow key={principle.id} label={principle.title} hint={[principle.id, principle.domain, principle.status].join(" · ")} />)}
            {!data.manifest?.principles.length && <SettingsRow label="暂无原则条目" />}
            <Document label="CORE.md" markdown={data.coreMarkdown} theme={theme} />
          </SettingsCard>
        </SettingsSection>}
        {tab === "skills" && <SettingsSection title="技能手册">
          <SettingsCard>
            {data.skills.map((skill) => <Document key={skill.path} label={skill.name}
              hint={[skill.path, skill.description, skill.content === null ? "全文不可用" : ""].filter(Boolean).join(" · ")}
              markdown={skill.content} theme={theme} />)}
            {!data.skills.length && <SettingsRow label="暂无技能手册" />}
          </SettingsCard>
        </SettingsSection>}
        {tab === "candidates" && <>
          <SettingsSection title="原则候选">
            <SettingsCard>
              {data.candidates.map((item) => <View key={item.mistakeClass}>
                <SettingsRow label={item.mistakeClass} hint={[item.status, "出现 " + item.occurrences + " 次", item.proposedDomain].join(" · ")} />
                {item.summary && <SettingsRow label="候选摘要" hint={item.summary} />}
                {item.l3RootCause && <SettingsRow label="L3 认知根因" hint={item.l3RootCause} />}
              </View>)}
              {!data.candidates.length && <SettingsRow label="暂无原则候选" />}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="工程加固建议">
            <SettingsCard>
              {data.hardenSuggestions.map((item) => <SettingsRow key={item.id}
                label={item.title + " · " + item.mechanism} hint={item.description} />)}
              {!data.hardenSuggestions.length && <SettingsRow label="暂无加固建议" />}
            </SettingsCard>
          </SettingsSection>
        </>}
        {tab === "history" && <>
          <SettingsSection title="版本历史">
            <SettingsCard>
              <Document label="CHANGELOG.md" markdown={data.changelogMarkdown} theme={theme} />
              <SettingsRow label="可回滚标签" hint={data.rollbackTags.join("、") || "暂无标签"} />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="最近复盘">
            <SettingsCard>
              {[...data.recentRetros].reverse().map((retro) => <Document key={retro.date} label={retro.date}
                hint={retro.markdown === null ? [retro.summary, "仅有摘要，全文不可用"].filter(Boolean).join("\n") : retro.summary}
                markdown={retro.markdown} theme={theme} />)}
              {!data.recentRetros.length && <SettingsRow label="最近一周暂无复盘" />}
            </SettingsCard>
          </SettingsSection>
        </>}
      </>}
    </Modal.Content>
  </Modal>;
}
