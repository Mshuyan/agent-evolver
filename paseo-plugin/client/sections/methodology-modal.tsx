import { Modal, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import type { EvolverInspectResult } from "../../shared/contracts.ts";
import { ActionRow, Divided, TabBar, type Theme } from "./common.tsx";

const tabs = [
  { id: "principles", title: "原则" },
  { id: "skills", title: "技能" },
  { id: "candidates", title: "候选" },
  { id: "history", title: "历史" },
] as const;

function Document({ label, hint, markdown, theme }: {
  label: string; hint?: string; markdown: string | null; theme: Theme;
}) {
  const [open, setOpen] = useState(false);
  if (markdown === null) return <SettingsRow label={label} hint={hint ?? "此文档暂无可读取的内容。"} />;
  return <Divided theme={theme}>
    <ActionRow label={label} hint={hint} actionLabel={open ? "收起全文" : "查看全文"} onPress={() => setOpen(!open)} theme={theme} />
    {open && <Text selectable style={{
      color: theme.colors.foreground, backgroundColor: theme.colors.surface0, fontSize: 14, lineHeight: 22,
      paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8,
    }}>{markdown || "此文档为空。"}</Text>}
  </Divided>;
}

export function MethodologyModal({ data, loading, error, theme, onClose, refresh }: {
  data?: EvolverInspectResult; loading: boolean; error?: string | null; theme: Theme; onClose(): void; refresh(): void;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("principles");
  return <Modal title={"规则" + (data?.ok && data.version ? " · " + data.version : "")} open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Modal.Content>
      <TabBar compact items={tabs} value={tab} onChange={setTab} theme={theme} />
      {(!data?.ok || error) && <SettingsCard>
        <SettingsRow label={loading ? "读取中…" : "无法读取规则"} error={error ?? data?.error} />
        {!loading && <ActionRow label="重新读取" actionLabel="重试" onPress={refresh} theme={theme} />}
      </SettingsCard>}
      {data?.ok && <>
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
              {data.candidates.map((item) => <Divided key={item.mistakeClass} theme={theme}>
                <SettingsRow label={item.mistakeClass} hint={[item.status, "出现 " + item.occurrences + " 次", item.proposedDomain].join(" · ")} />
                {item.summary && <SettingsRow label="候选摘要" hint={item.summary} />}
                {item.l3RootCause && <SettingsRow label="L3 认知根因" hint={item.l3RootCause} />}
              </Divided>)}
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
        </>}
      </>}
    </Modal.Content>
  </Modal>;
}
